#import "shell.h"
#import <AuthenticationServices/AuthenticationServices.h>
#import <CommonCrypto/CommonDigest.h>
#import <netinet/in.h>
#import <stdatomic.h>
#import <sys/socket.h>

static const NSUInteger maxAnswer = 64 * 1024;
static const NSTimeInterval patience = 10;

// A connector kept somewhere else is another person's, or a test. Its settings stay apart too.
NSUserDefaults *preferences(void) {
    static NSUserDefaults *defaults;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *folder = NSProcessInfo.processInfo.environment[@"OR3_AGENT_DATA_DIR"];
        if (!folder.length) {
            defaults = NSUserDefaults.standardUserDefaults;
            return;
        }
        unsigned char hash[CC_SHA256_DIGEST_LENGTH];
        NSData *bytes = [folder dataUsingEncoding:NSUTF8StringEncoding];
        CC_SHA256(bytes.bytes, (CC_LONG)bytes.length, hash);
        NSString *name = [NSString stringWithFormat:@"%@.%02x%02x%02x%02x%02x%02x",
                                                    NSBundle.mainBundle.bundleIdentifier, hash[0], hash[1], hash[2],
                                                    hash[3], hash[4], hash[5]];
        defaults = [[NSUserDefaults alloc] initWithSuiteName:name];
    });
    return defaults;
}

BOOL secure(NSURL *url) {
    return [url.scheme.lowercaseString isEqual:@"https"] && url.host.length && !url.user && !url.password;
}
// A copy of OR3 running on this Mac.
BOOL local(NSURL *url) {
    return [url.scheme.lowercaseString isEqual:@"http"] &&
           [@[ @"localhost", @"127.0.0.1" ] containsObject:url.host.lowercaseString ?: @""] && !url.user &&
           !url.password;
}
NSString *originOf(NSURL *url) {
    if (!secure(url) && !local(url))
        return nil;
    NSString *host = url.host.lowercaseString;
    // Letters from other alphabets arrive as xn--, so a look-alike name looks like one.
    if (host.length > 253 || ![host rangeOfString:@"^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$" options:NSRegularExpressionSearch].length ||
        [host containsString:@".."])
        return nil;
    int port = url.port.intValue, usual = secure(url) ? 443 : 80;
    NSString *scheme = url.scheme.lowercaseString;
    if (!url.port || port == usual)
        return [NSString stringWithFormat:@"%@://%@", scheme, host];
    return port > 0 && port < 65536 ? [NSString stringWithFormat:@"%@://%@:%d", scheme, host, port] : nil;
}
NSString *hostOf(NSString *origin) {
    return [origin componentsSeparatedByString:@"://"].lastObject;
}
NSDictionary *cleanAddress(NSString *text) {
    text = [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!text.length || text.length > 500)
        return @{@"problem" : @"address"};
    if (![text containsString:@"://"]) {
        NSString *host = [text componentsSeparatedByCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@":/"]].firstObject;
        BOOL here = [@[ @"localhost", @"127.0.0.1" ] containsObject:host.lowercaseString];
        text = [(here ? @"http://" : @"https://") stringByAppendingString:text];
    }
    NSURL *url = [NSURL URLWithString:text];
    NSString *origin = originOf(url);
    if (origin)
        return @{@"origin" : origin};
    BOOL plain = [url.scheme.lowercaseString isEqual:@"http"] && url.host.length;
    return @{@"problem" : plain ? @"insecure" : @"address"};
}

NSString *problemOf(NSError *error) {
    switch (error.code) {
    case NSURLErrorSecureConnectionFailed:
    case NSURLErrorServerCertificateHasBadDate:
    case NSURLErrorServerCertificateUntrusted:
    case NSURLErrorServerCertificateHasUnknownRoot:
    case NSURLErrorServerCertificateNotYetValid:
    case NSURLErrorAppTransportSecurityRequiresSecureConnection:
        return @"insecure";
    }
    return @"unreachable";
}

// One small question to a server nobody has vouched for: no cookies, no redirects, little time, little room.
@interface Question : NSObject <NSURLSessionDataDelegate>
@property(copy) void (^then)(NSInteger status, NSData *body, NSURL *moved, NSError *error);
@property NSMutableData *body;
@property NSURL *moved;
@property LocalServer *server;
@end
@implementation Question
+ (void)ask:(NSString *)address timeout:(NSTimeInterval)timeout server:(LocalServer *)server then:(void (^)(NSInteger, NSData *, NSURL *, NSError *))then {
    Question *question = [Question new];
    question.then = then;
    question.server = server;
    question.body = [NSMutableData new];
    NSURLSessionConfiguration *settings = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    settings.timeoutIntervalForRequest = settings.timeoutIntervalForResource = timeout;
    settings.HTTPCookieStorage = nil;
    settings.URLCredentialStorage = nil;
    settings.HTTPAdditionalHeaders = @{@"Accept" : @"application/json"};
    NSURLSession *session = [NSURLSession sessionWithConfiguration:settings
                                                          delegate:question
                                                     delegateQueue:NSOperationQueue.mainQueue];
    [[session dataTaskWithURL:[NSURL URLWithString:address]] resume];
    [session finishTasksAndInvalidate];
}
- (void)URLSession:(NSURLSession *)session didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge
    completionHandler:(TrustAnswer)completion {
    if (_server)
        [_server answer:challenge completion:completion];
    else
        completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
}
- (void)URLSession:(NSURLSession *)session
                          task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response
                    newRequest:(NSURLRequest *)request
             completionHandler:(void (^)(NSURLRequest *))completion {
    _moved = request.URL;
    completion(nil);
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
    [_body appendData:data];
    if (_body.length > maxAnswer) {
        _body.length = 0;
        [task cancel];
    }
}
- (void)URLSession:(NSURLSession *)session
                    task:(NSURLSessionTask *)task
    didCompleteWithError:(NSError *)error {
    NSInteger status = [task.response isKindOfClass:NSHTTPURLResponse.class] ? [(id)task.response statusCode] : 0;
    // Too much to be ours. It did answer, so it isn't unreachable.
    if (error.code == NSURLErrorCancelled)
        error = nil;
    _then(status, _body, _moved, error);
}
@end

static id json(NSData *data) {
    id value = data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    return [value isKindOfClass:NSDictionary.class] ? value : nil;
}
static BOOL yes(id value) {
    return [value isKindOfClass:NSNumber.class] && [value boolValue];
}
static BOOL text(id value, NSUInteger most) {
    return [value isKindOfClass:NSString.class] && [value length] && [value length] <= most;
}
// Only advertise an explicit OR3 reply. A generic health check can match unrelated local apps.
void findLocalServers(NSArray<NSNumber *> *ports, void (^then)(NSArray *)) {
    NSMutableArray *found = [NSMutableArray new];
    __block NSUInteger pending = ports.count;
    if (!pending) {
        then(@[]);
        return;
    }
    for (NSNumber *port in ports) {
        NSString *origin = [NSString stringWithFormat:@"http://127.0.0.1:%@", port];
        [Question ask:[origin stringByAppendingString:@"/api/server-info"]
              timeout:1.5 server:nil
                 then:^(NSInteger status, NSData *body, NSURL *moved, NSError *error) {
                     if (!error && !moved && status == 200 && json(body)[@"or3"] == (__bridge id)kCFBooleanTrue)
                         [found addObject:origin];
                     // Question always finishes on the main queue. Keep the default port first.
                     if (--pending == 0)
                         then([found sortedArrayUsingSelector:@selector(compare:)]);
                 }];
    }
}
static void check(NSString *origin, LocalServer *server, void (^then)(NSDictionary *)) {
    void (^problem)(NSString *) = ^(NSString *name) {
        then(@{@"origin" : origin, @"problem" : name});
    };
    [Question ask:[origin stringByAppendingString:@"/api/server-info"]
          timeout:patience server:server
             then:^(NSInteger status, NSData *body, NSURL *moved, NSError *error) {
                 if (error) {
                     problem(problemOf(error));
                     return;
                 }
                 NSString *elsewhere = moved ? originOf(moved) : nil;
                 if (elsewhere && ![elsewhere isEqual:origin]) {
                     then(@{@"origin" : origin, @"problem" : @"moved", @"movedTo" : elsewhere});
                     return;
                 }
                 NSDictionary *info = status == 200 ? json(body) : nil;
                 if (yes(info[@"or3"])) {
                     NSMutableDictionary *result = [@{
                         @"origin" : origin,
                         @"name" : text(info[@"name"], 80) ? info[@"name"] : @"OR3",
                         @"accounts" : @(yes(info[@"accounts"])),
                         @"appSignIn" : @(yes(info[@"appSignIn"])),
                         @"agents" : @(yes(info[@"agents"])),
                         @"old" : @NO
                     } mutableCopy];
                     if (text(info[@"relayUrl"], 300))
                         result[@"relayUrl"] = info[@"relayUrl"];
                     then(result);
                     return;
                 }
                 if (server || status >= 500) {
                     problem(@"unreachable");
                     return;
                 }
                 // Versions before the Mac app have only this. They still work as an ordinary website.
                 [Question ask:[origin stringByAppendingString:@"/api/health"]
                       timeout:patience server:server
                          then:^(NSInteger status, NSData *body, NSURL *moved, NSError *error) {
                              NSDictionary *health = status == 200 ? json(body) : nil;
                              if (error)
                                  problem(problemOf(error));
                              else if ([@[ @"ok", @"degraded" ] containsObject:health[@"status"] ?: @""] &&
                                       text(health[@"timestamp"], 40) &&
                                       [health[@"uptime"] isKindOfClass:NSNumber.class])
                                  then(@{
                                      @"origin" : origin,
                                      @"name" : @"OR3",
                                      @"accounts" : @YES,
                                      @"appSignIn" : @NO,
                                      @"agents" : @NO,
                                      @"old" : @YES
                                  });
                              else
                                  problem(@"not_or3");
                          }];
             }];
}

void checkServer(NSString *origin, void (^then)(NSDictionary *)) {
    check(origin, nil, then);
}
void checkManagedServer(LocalServer *server, void (^then)(NSDictionary *)) {
    NSString *origin = server.origin;
    if (!origin)
        then(@{@"problem" : @"unreachable"});
    else
        check(origin, server, then);
}

static NSString *base64url(NSData *data) {
    NSString *text = [data base64EncodedStringWithOptions:0];
    text = [text stringByReplacingOccurrencesOfString:@"+" withString:@"-"];
    text = [text stringByReplacingOccurrencesOfString:@"/" withString:@"_"];
    return [text stringByReplacingOccurrencesOfString:@"=" withString:@""];
}
static NSString *randomSecret(void) {
    unsigned char bytes[32];
    arc4random_buf(bytes, sizeof(bytes));
    return base64url([NSData dataWithBytes:bytes length:sizeof(bytes)]);
}

NSDictionary *queryOf(NSURL *url) {
    NSMutableDictionary *query = [NSMutableDictionary new];
    if (url)
        for (NSURLQueryItem *item in [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO].queryItems) {
            if (!item.value || query[item.name])
                return nil;
            query[item.name] = item.value;
        }
    return query;
}
BOOL matches(id text, NSString *pattern) {
    // The whole text: `$` alone would let a line break through at the end.
    return [text isKindOfClass:NSString.class] && [text length] &&
           [text rangeOfString:pattern options:NSRegularExpressionSearch].length == [text length];
}

@interface Browser : NSObject <ASWebAuthenticationPresentationContextProviding>
@property NSWindow *window;
@property ASWebAuthenticationSession *session;
/// Ends this once, from any thread. nil when it has ended.
@property(copy) void (^finish)(NSURL *, NSError *);
@end
@implementation Browser
- (ASPresentationAnchor)presentationAnchorForWebAuthenticationSession:(ASWebAuthenticationSession *)session {
    return _window;
}
@end
static Browser *browser;

void cancelSignIn(void) {
    if (!browser.finish)
        return;
    // macOS only promises to call back when the person cancels, not when the app does.
    browser.finish(nil, [NSError errorWithDomain:ASWebAuthenticationSessionErrorDomain
                                            code:ASWebAuthenticationSessionErrorCodeCanceledLogin
                                        userInfo:nil]);
    [browser.session cancel];
}

/// Opens the normal browser at `url` until it comes back to or3-mac://`host`. `then` gets what came with it.
static void browse(NSURL *url, NSString *host, NSWindow *window, void (^then)(NSDictionary *, NSString *)) {
    cancelSignIn();
    Browser *mine = browser = [Browser new];
    mine.window = window;
    void (^finish)(NSURL *, NSError *) = ^(NSURL *back, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!mine.finish)
                return;
            mine.finish = nil;
            mine.session = nil;
            if (browser == mine)
                browser = nil;
            if (error || ![back.scheme isEqual:@"or3-mac"] || ![back.host isEqual:host]) {
                then(nil, error.code == ASWebAuthenticationSessionErrorCodeCanceledLogin ? @"cancelled" : @"sign_in");
                return;
            }
            then(queryOf(back), nil);
        });
    };
    mine.finish = finish;
#ifdef OR3_CHECK
    // The test plays the browser: it reads this address and writes where the browser would have gone.
    NSString *folder = dataDirectory();
    [url.absoluteString writeToFile:[folder stringByAppendingPathComponent:@"sign-in"]
                         atomically:YES
                           encoding:NSUTF8StringEncoding
                              error:nil];
    __block int waited = 0;
    [NSTimer scheduledTimerWithTimeInterval:0.1
                                    repeats:YES
                                      block:^(NSTimer *timer) {
                                          if (!mine.finish) {
                                              [timer invalidate];
                                              return;
                                          }
                                          NSString *path = [folder stringByAppendingPathComponent:@"signed-in"];
                                          NSString *back = [NSString stringWithContentsOfFile:path
                                                                                     encoding:NSUTF8StringEncoding
                                                                                        error:nil];
                                          if (!back && ++waited < 1200)
                                              return;
                                          [timer invalidate];
                                          [NSFileManager.defaultManager removeItemAtPath:path error:nil];
                                          finish([NSURL URLWithString:back ?: @""], nil);
                                      }];
#else
    mine.session = [[ASWebAuthenticationSession alloc] initWithURL:url
                                                 callbackURLScheme:@"or3-mac"
                                                 completionHandler:finish];
    mine.session.presentationContextProvider = mine;
    if (![mine.session start])
        finish(nil, [NSError errorWithDomain:@"net.or3" code:0 userInfo:nil]);
#endif
}

// The browser only ever sees a fingerprint of the secret. The code it brings back is worth nothing without it.
void signInWithBrowser(NSString *origin, NSWindow *window, void (^then)(NSDictionary *, NSString *)) {
    NSString *verifier = randomSecret(), *state = randomSecret();
    NSData *bytes = [verifier dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char hash[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(bytes.bytes, (CC_LONG)bytes.length, hash);
    NSString *challenge = base64url([NSData dataWithBytes:hash length:sizeof(hash)]);
    NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"%@/desktop/sign-in?challenge=%@&state=%@", origin,
                                                                 challenge, state]];
    browse(url, @"signed-in", window, ^(NSDictionary *query, NSString *problem) {
        NSString *code = query[@"code"];
        if (query && [query[@"state"] isEqual:state] && matches(code, @"^[A-Za-z0-9_-]{43}$"))
            then(@{@"code" : code, @"verifier" : verifier}, nil);
        else
            then(nil, problem ?: @"sign_in");
    });
}

// OpenRouter only comes back to a website, or to a port on this Mac. So the app listens on a free one, and sends the
// browser on to or3-mac:, which ends the session and brings the app to the front.
static NSURL *answerBrowser(int client, NSString *state) {
    struct timeval wait = {5, 0};
    setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &wait, sizeof(wait));
    int yes = 1;
    setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
    // Closing with something unread would drop the answer, and cookies from every other port on localhost come along.
    NSMutableData *asked = [NSMutableData new];
    NSData *end = [@"\r\n\r\n" dataUsingEncoding:NSASCIIStringEncoding];
    NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:wait.tv_sec];
    char some[8192];
    while (asked.length < maxAnswer && limit.timeIntervalSinceNow > 0) {
        ssize_t count = recv(client, some, sizeof(some), 0);
        if (count <= 0)
            break;
        NSUInteger seen = asked.length > 3 ? asked.length - 3 : 0;
        [asked appendBytes:some length:(NSUInteger)count];
        if ([asked rangeOfData:end options:0 range:NSMakeRange(seen, asked.length - seen)].length)
            break;
    }
    NSString *text = [[NSString alloc] initWithData:asked encoding:NSISOLatin1StringEncoding];
    NSArray *line = [[text componentsSeparatedByString:@"\r\n"].firstObject componentsSeparatedByString:@" "];
    NSURL *url = line.count == 3 && [line[0] isEqual:@"GET"] && [line[1] hasPrefix:@"/"]
                     ? [NSURL URLWithString:[@"http://localhost" stringByAppendingString:line[1]]]
                     : nil;
    NSDictionary *query = queryOf(url);
    NSURLComponents *back = [NSURLComponents componentsWithString:@"or3-mac://openrouter"];
    NSString *answer = @"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    BOOL good = NO;
    if ([url.path isEqual:@"/openrouter"]) {
        NSString *code = query[@"code"];
        good = !query[@"error"] && [query[@"state"] isEqual:state] && matches(code, @"^[!-~]{1,1024}$");
        // A refusal comes without the state. It only counts where the session itself follows it to or3-mac:.
        if (good)
            back.queryItems = @[ [NSURLQueryItem queryItemWithName:@"code" value:code],
                                 [NSURLQueryItem queryItemWithName:@"state" value:state] ];
        if (good || query[@"error"])
            answer = [NSString stringWithFormat:@"HTTP/1.1 302 Found\r\nLocation: %@\r\n"
                                                 "Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n"
                                                 "Content-Length: 0\r\nConnection: close\r\n\r\n",
                                                back.string];
        else
            answer = @"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nConnection: "
                      "close\r\n\r\nOpenRouter wasn't connected. You can close this tab and go back to OR3.\n";
    }
    const char *bytes = answer.UTF8String;
    send(client, bytes, strlen(bytes), 0);
    close(client);
    return good ? back.URL : nil;
}
dispatch_block_t connectOpenRouter(NSString *challenge, NSString *state, NSString *clientID, NSString *site, NSWindow *window,
                                   void (^then)(NSString *, NSString *)) {
    struct sockaddr_in address = {.sin_len = sizeof(address), .sin_family = AF_INET};
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    socklen_t size = sizeof(address);
    int listener = socket(AF_INET, SOCK_STREAM, 0);
    // The agent programs the app starts don't get this port. A visitor who left again can't hold up `accept`.
    if (listener < 0 || fcntl(listener, F_SETFD, FD_CLOEXEC) || fcntl(listener, F_SETFL, O_NONBLOCK) ||
        bind(listener, (struct sockaddr *)&address, size) || listen(listener, 8) ||
        getsockname(listener, (struct sockaddr *)&address, &size)) {
        if (listener >= 0)
            close(listener);
        then(nil, @"sign_in");
        return nil;
    }
    dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    dispatch_source_t ready = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)listener, 0, queue);
    NSURLComponents *url = [NSURLComponents componentsWithString:@"https://openrouter.ai/auth"];
    NSString *back = [NSString stringWithFormat:@"http://localhost:%d/openrouter", ntohs(address.sin_port)];
    NSMutableArray *items = [NSMutableArray new];
    if (clientID)
        [items addObject:[NSURLQueryItem queryItemWithName:@"client_id" value:clientID]];
    [@{@"callback_url" : back, @"state" : state, @"code_challenge" : challenge, @"code_challenge_method" : @"S256",
       @"key_label" : site ? [@"OR3 · " stringByAppendingString:hostOf(site)] : @"OR3 for Mac"}
        enumerateKeysAndObjectsUsingBlock:^(NSString *name, NSString *value, BOOL *stop) {
            [items addObject:[NSURLQueryItem queryItemWithName:name value:value]];
        }];
    url.queryItems = items;
    browse(url.URL, @"openrouter", window, ^(NSDictionary *query, NSString *problem) {
        dispatch_source_cancel(ready);
        if (!query[@"error"] && [query[@"state"] isEqual:state] && matches(query[@"code"], @"^[!-~]{1,1024}$"))
            then(query[@"code"], nil);
        else
            then(nil, problem ?: @"sign_in");
    });
    Browser *mine = browser;
    dispatch_source_set_event_handler(ready, ^{
        static atomic_int visitors;
        int client = accept(listener, NULL, NULL);
        if (client < 0)
            return;
        // A browser may open a second connection and say nothing on it, so none waits for another. Not too many
        // either: each holds a thread.
        if (atomic_fetch_add(&visitors, 1) >= 8 || fcntl(client, F_SETFD, FD_CLOEXEC) || fcntl(client, F_SETFL, 0)) {
            close(client);
            atomic_fetch_sub(&visitors, 1);
            return;
        }
        dispatch_async(queue, ^{
            NSURL *found = answerBrowser(client, state);
            atomic_fetch_sub(&visitors, 1);
            if (!found)
                return;
            // Someone who finished in another tab, from a link in an email say, never comes past the session.
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                if (!mine.finish)
                    return;
                mine.finish(found, nil);
                [mine.session cancel];
            });
        });
    });
    dispatch_source_set_cancel_handler(ready, ^{ close(listener); });
    dispatch_resume(ready);
    return ^{
        if (browser == mine)
            cancelSignIn();
    };
}
