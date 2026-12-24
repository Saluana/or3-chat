#import "shell.h"
#import <AuthenticationServices/AuthenticationServices.h>
#import <CommonCrypto/CommonDigest.h>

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
@end
@implementation Question
+ (void)ask:(NSString *)address then:(void (^)(NSInteger, NSData *, NSURL *, NSError *))then {
    Question *question = [Question new];
    question.then = then;
    question.body = [NSMutableData new];
    NSURLSessionConfiguration *settings = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    settings.timeoutIntervalForRequest = settings.timeoutIntervalForResource = patience;
    settings.HTTPCookieStorage = nil;
    settings.URLCredentialStorage = nil;
    settings.HTTPAdditionalHeaders = @{@"Accept" : @"application/json"};
    NSURLSession *session = [NSURLSession sessionWithConfiguration:settings
                                                          delegate:question
                                                     delegateQueue:NSOperationQueue.mainQueue];
    [[session dataTaskWithURL:[NSURL URLWithString:address]] resume];
    [session finishTasksAndInvalidate];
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
void checkServer(NSString *origin, void (^then)(NSDictionary *)) {
    void (^problem)(NSString *) = ^(NSString *name) {
        then(@{@"origin" : origin, @"problem" : name});
    };
    [Question ask:[origin stringByAppendingString:@"/api/server-info"]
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
                 if (status >= 500) {
                     problem(@"unreachable");
                     return;
                 }
                 // Versions before the Mac app have only this. They still work as an ordinary website.
                 [Question ask:[origin stringByAppendingString:@"/api/health"]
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

@interface Browser : NSObject <ASWebAuthenticationPresentationContextProviding>
@property NSWindow *window;
@property ASWebAuthenticationSession *session;
@end
@implementation Browser
- (ASPresentationAnchor)presentationAnchorForWebAuthenticationSession:(ASWebAuthenticationSession *)session {
    return _window;
}
@end
static Browser *browser;

void cancelSignIn(void) { [browser.session cancel]; }

// The browser only ever sees a fingerprint of the secret. The code it brings back is worth nothing without it.
void signInWithBrowser(NSString *origin, NSWindow *window, void (^then)(NSDictionary *, NSString *)) {
    cancelSignIn();
    NSString *verifier = randomSecret(), *state = randomSecret();
    NSData *bytes = [verifier dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char hash[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(bytes.bytes, (CC_LONG)bytes.length, hash);
    NSString *challenge = base64url([NSData dataWithBytes:hash length:sizeof(hash)]);
    NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"%@/desktop/sign-in?challenge=%@&state=%@", origin,
                                                                 challenge, state]];
    Browser *mine = browser = [Browser new];
    mine.window = window;
    void (^finish)(NSURL *, NSError *) = ^(NSURL *back, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (browser == mine)
                browser = nil;
            NSMutableDictionary *query = [NSMutableDictionary new];
            for (NSURLQueryItem *item in [NSURLComponents componentsWithURL:back ?: [NSURL URLWithString:@"or3-mac:"]
                                                    resolvingAgainstBaseURL:NO]
                     .queryItems)
                query[item.name] = item.value;
            NSString *code = query[@"code"];
            if (!error && [back.scheme isEqual:@"or3-mac"] && [back.host isEqual:@"signed-in"] &&
                [query[@"state"] isEqual:state] &&
                [code rangeOfString:@"^[A-Za-z0-9_-]{43}$" options:NSRegularExpressionSearch].length)
                then(@{@"code" : code, @"verifier" : verifier}, nil);
            else
                then(nil, error.code == ASWebAuthenticationSessionErrorCodeCanceledLogin ? @"cancelled" : @"sign_in");
        });
    };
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
