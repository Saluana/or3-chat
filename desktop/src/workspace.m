#import "shell.h"
#import "finder.h"
#import <CommonCrypto/CommonDigest.h>

// A sealed message and one byte, as base64. The same limit as MAX_LOCAL_FRAME_BYTES.
static const NSUInteger maxFrame = (64 * 1024 + 1 + 2) / 3 * 4;
static const NSUInteger maxPipes = 8;

static WKWebsiteDataStore *storeFor(NSString *origin) {
#ifdef OR3_CHECK
    static NSMutableDictionary *stores;
    stores = stores ?: [NSMutableDictionary new];
    return stores[origin] = stores[origin] ?: WKWebsiteDataStore.nonPersistentDataStore;
#else
    // One store for each server, and none shared with a connector kept somewhere else.
    NSString *folder = NSProcessInfo.processInfo.environment[@"OR3_AGENT_DATA_DIR"] ?: @"";
    NSData *name = [[NSString stringWithFormat:@"or3 workspace\n%@\n%@", folder, origin]
        dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char hash[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(name.bytes, (CC_LONG)name.length, hash);
    hash[6] = (hash[6] & 0x0f) | 0x80;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    return [WKWebsiteDataStore dataStoreForIdentifier:[[NSUUID alloc] initWithUUIDBytes:hash]];
#endif
}
static WKWebViewConfiguration *configure(WKWebsiteDataStore *store) {
    WKWebViewConfiguration *configuration = [WKWebViewConfiguration new];
    configuration.websiteDataStore = store;
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    configuration.applicationNameForUserAgent = @"OR3Mac";
    return configuration;
}
static void openOutside(NSURL *url) {
#ifdef OR3_CHECK
    NSLog(@"CHECK outside %@", url.host ?: url.scheme);
#else
    [NSWorkspace.sharedWorkspace openURL:url];
#endif
}
/// Where a trip may go. A test's other site can only be on this Mac.
static BOOL visitable(NSURL *url) {
#ifdef OR3_CHECK
    if (local(url))
        return YES;
#endif
    return secure(url);
}
static BOOL isGoogle(NSURL *url) { return [url.host.lowercaseString isEqual:@"accounts.google.com"]; }
static NSString *frameOrigin(WKFrameInfo *frame) {
    WKSecurityOrigin *from = frame.securityOrigin;
    NSURLComponents *address = [NSURLComponents new];
    address.scheme = from.protocol;
    address.host = from.host;
    if (from.port)
        address.port = @(from.port);
    return originOf(address.URL);
}

NSArray<NSURL *> *placesFor(NSURL *chosen) {
    if (![chosen checkResourceIsReachableAndReturnError:nil])
        return @[ chosen, chosen ];
    NSURL *directory = [NSFileManager.defaultManager URLForDirectory:NSItemReplacementDirectory
                                                            inDomain:NSUserDomainMask
                                                   appropriateForURL:chosen
                                                              create:YES
                                                               error:nil];
    return directory ? @[ [directory URLByAppendingPathComponent:chosen.lastPathComponent], chosen ] : nil;
}
BOOL putInPlace(NSArray<NSURL *> *places, BOOL whole) {
    if (!whole) {
        [NSFileManager.defaultManager removeItemAtURL:places[0] error:nil];
        return NO;
    }
    return [places[0] isEqual:places[1]] || [NSFileManager.defaultManager replaceItemAtURL:places[1]
                                                                             withItemAtURL:places[0]
                                                                            backupItemName:nil
                                                                                   options:0
                                                                          resultingItemURL:nil
                                                                                     error:nil];
}

@class Trip;
@interface Workspace () <WKScriptMessageHandlerWithReply, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate>
@property(weak) Connector *connector;
@property WKWebView *web;
@property NSProgressIndicator *spinner;
@property BOOL signIn;
@property LocalServer *localServer;
@property WKNavigation *initialNavigation;
@property NSString *chatAttempt;
@property(copy) dispatch_block_t chatDone;
@property NSDictionary *handed;
/// The page's number for a pipe, and the connector's.
@property NSMutableDictionary<NSNumber *, NSNumber *> *pipes;
/// Where each download is written, and where the person wants it.
@property NSMapTable<WKDownload *, NSArray<NSURL *> *> *saving;
@property Trip *trip;
@property(copy) dispatch_block_t stopOpenRouter;
@property NSButton *cancelOpenRouterButton;
@property NSUInteger openRouterAttempt;
- (void)returned:(NSURLRequest *)request;
- (void)google:(NSURL *)url;
- (void)tripFailed:(NSString *)host;
@end

/**
 * Paying, connecting a service and some sign-ins visit another site and come back. They get a small window
 * that shares the cookies and nothing else. It appears only when there is something to see, because an
 * account provider may bounce the page away and back in an instant.
 */
@interface Trip : NSObject <WKNavigationDelegate, WKUIDelegate, NSWindowDelegate>
@property(weak) Workspace *home;
@property NSWindow *window;
@property WKWebView *web;
@end
@implementation Trip
- (instancetype)initFrom:(Workspace *)home request:(NSURLRequest *)request {
    if ((self = [super init])) {
        _home = home;
        _web = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 560, 720)
                                  configuration:configure(home.web.configuration.websiteDataStore)];
        _web.navigationDelegate = self;
        _web.UIDelegate = self;
        [_web loadRequest:request];
    }
    return self;
}
- (void)close {
    _web.navigationDelegate = nil;
    _web.UIDelegate = nil;
    [_web stopLoading];
    _window.delegate = nil;
    [_window close];
    _window = nil;
    if (_home.trip == self)
        _home.trip = nil;
}
- (void)windowWillClose:(NSNotification *)note {
    [self close];
}
- (void)webView:(WKWebView *)view
    decidePolicyForNavigationAction:(WKNavigationAction *)action
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSURL *url = action.request.URL;
    if (action.targetFrame && !action.targetFrame.mainFrame) {
        decide(WKNavigationActionPolicyAllow);
        return;
    }
    if ([originOf(url) isEqual:_home.origin]) {
        decide(WKNavigationActionPolicyCancel);
        Workspace *home = _home;
        [self close];
        [home returned:action.request];
    } else if (isGoogle(url)) {
        decide(WKNavigationActionPolicyCancel);
        Workspace *home = _home;
        [self close];
        [home google:url];
    } else
        decide(visitable(url) ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}
- (WKWebView *)webView:(WKWebView *)view
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)action
                    windowFeatures:(WKWindowFeatures *)features {
    if (secure(action.request.URL))
        openOutside(action.request.URL);
    return nil;
}
// The person always sees which site they are typing into.
- (void)webView:(WKWebView *)view didCommitNavigation:(WKNavigation *)navigation {
    if (!_window) {
        _window = [[NSWindow alloc]
            initWithContentRect:_web.frame
                      styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable
                        backing:NSBackingStoreBuffered
                          defer:NO];
        _window.releasedWhenClosed = NO;
        _window.contentView = _web;
        _window.delegate = self;
#ifdef OR3_CHECK
        if (![NSProcessInfo.processInfo.environment[@"OR3_CHECK_OFF_SCREEN"] isEqual:@"1"])
#endif
        {
            [_window center];
            [_window makeKeyAndOrderFront:nil];
        }
    }
    _window.title = hostOf(originOf(view.URL) ?: @"");
#ifdef OR3_CHECK
    NSLog(@"CHECK trip %@", _window.title);
#endif
}
- (void)webView:(WKWebView *)view
    didFailProvisionalNavigation:(WKNavigation *)navigation
                       withError:(NSError *)error {
    if (![error.domain isEqual:NSURLErrorDomain] || error.code == NSURLErrorCancelled)
        return;
    Workspace *home = _home;
    NSURL *url = error.userInfo[NSURLErrorFailingURLErrorKey];
    [self close];
    [home tripFailed:url.host ?: @"that page"];
}
@end

@implementation Workspace
- (instancetype)initWithOrigin:(NSString *)origin
                        script:(NSString *)script
                     connector:(Connector *)connector
                        agents:(BOOL)agents
                        signIn:(BOOL)signIn
                   localServer:(LocalServer *)localServer {
    if ((self = [super init])) {
        _origin = origin;
        _connector = connector;
        _agents = agents;
        _signIn = signIn;
        _localServer = localServer;
        _pipes = [NSMutableDictionary new];
        _saving = [NSMapTable strongToStrongObjectsMapTable];
        WKWebViewConfiguration *configuration = configure(storeFor(origin));
        WKUserContentController *controller = configuration.userContentController;
        [controller addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"or3mac"];
        NSData *options = [NSJSONSerialization dataWithJSONObject:@{@"origin" : origin, @"agents" : @(agents), @"signIn" : @(signIn), @"managedLocal" : @(localServer != nil)}
                                                          options:NSJSONWritingWithoutEscapingSlashes
                                                            error:nil];
        NSString *source =
            [script stringByReplacingOccurrencesOfString:@"= OPTIONS"
                                              withString:[@"= " stringByAppendingString:[[NSString alloc]
                                                                                            initWithData:options
                                                                                                encoding:NSUTF8StringEncoding]]];
        [controller addUserScript:[[WKUserScript alloc] initWithSource:source
                                                         injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                      forMainFrameOnly:YES]];
        _view = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 100, 100)];
        _web = [[WKWebView alloc] initWithFrame:_view.bounds configuration:configuration];
        _web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        _web.navigationDelegate = self;
        _web.UIDelegate = self;
        _web.hidden = YES;
        [_web addObserver:self forKeyPath:@"underPageBackgroundColor" options:0 context:nil];
        [_view addSubview:_web];
        _spinner = [[NSProgressIndicator alloc] initWithFrame:NSMakeRect(38, 38, 24, 24)];
        _spinner.style = NSProgressIndicatorStyleSpinning;
        _spinner.displayedWhenStopped = NO;
        _spinner.autoresizingMask =
            NSViewMinXMargin | NSViewMaxXMargin | NSViewMinYMargin | NSViewMaxYMargin;
        [_view addSubview:_spinner];
    }
    return self;
}
- (void)dealloc {
    [_web removeObserver:self forKeyPath:@"underPageBackgroundColor"];
}
- (NSColor *)colour {
    return _web.hidden ? nil : _web.underPageBackgroundColor;
}
- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    [_ui workspacePainted];
}
- (NSURLRequest *)request:(NSString *)path {
    return [NSURLRequest requestWithURL:[NSURL URLWithString:[_origin stringByAppendingString:path]]
                            cachePolicy:NSURLRequestUseProtocolCachePolicy
                        timeoutInterval:20];
}
- (void)load:(NSString *)path {
    [_spinner startAnimation:nil];
    WKNavigation *navigation = [_web loadRequest:[self request:path]];
    if (!_loaded)
        _initialNavigation = navigation;
}
- (void)reload {
    if (_loaded)
        [_web reload];
    else
        [self load:@"/"];
}
- (void)finishSignIn:(NSDictionary *)handed {
    _handed = handed;
    [self load:@"/desktop/finish"];
}
- (BOOL)inFront {
    return _loaded && !_view.hiddenOrHasHiddenAncestor && _view.window.visible &&
           [originOf(_web.URL) isEqual:_origin]
#ifndef OR3_CHECK
           && NSApp.active && _view.window.keyWindow
#endif
        ;
}
#ifdef OR3_CHECK
/// Saved keys are sealed with one from the Mac's keychain. A test has a home without one, and must not ask.
- (void)_webCryptoMasterKeyForWebView:(WKWebView *)view completionHandler:(void (^)(NSData *))then {
    then([@"only-for-testing" dataUsingEncoding:NSUTF8StringEncoding]);
}
#endif
- (void)online {
    [_web evaluateJavaScript:@"dispatchEvent(new Event('online'))" completionHandler:nil];
}
- (void)dropPipes {
    for (NSNumber *pipe in _pipes.allValues)
        [_connector closePipe:pipe];
    [_pipes removeAllObjects];
}
- (void)close {
    [self chatUnavailable];
    [self dropPipes];
    [self endOpenRouter];
    [_trip close];
    _handed = nil;
    _loaded = NO;
    _web.navigationDelegate = nil;
    _web.UIDelegate = nil;
    [_web.configuration.userContentController removeAllScriptMessageHandlers];
    [_web.configuration.userContentController removeAllUserScripts];
    [_web stopLoading];
    [_view removeFromSuperview];
}
- (void)forget:(dispatch_block_t)then {
    [self close];
    [Workspace clearDataForOrigin:_origin then:then];
}
+ (void)clearDataForOrigin:(NSString *)origin then:(dispatch_block_t)then {
    [storeFor(origin) removeDataOfTypes:WKWebsiteDataStore.allWebsiteDataTypes
               modifiedSince:NSDate.distantPast
           completionHandler:then];
}
// Its own world, so nothing on the page can watch or change it. The person's session does the rest.
- (void)offer:(NSString *)offer then:(void (^)(BOOL))then {
    if (!_loaded) {
        then(NO);
        return;
    }
    [_web callAsyncJavaScript:
              // The agent-link contract calls the end time `endsAt`; the server calls it `expiresAt`.
              @"const { offerId, route, endsAt } = JSON.parse(offer);"
               "const stop = new AbortController(); setTimeout(() => stop.abort(), 10000);"
               "const answer = await fetch('/api/agents/link-offers', { method: 'POST', signal: stop.signal, "
               "body: JSON.stringify({ offerId, route, expiresAt: endsAt }), "
               "headers: { 'content-type': 'application/json', 'x-or3-agents-intent': 'link' } });"
               "return answer.ok;"
                    arguments:@{@"offer" : offer}
                      inFrame:nil
               inContentWorld:[WKContentWorld worldWithName:@"or3-shell"]
            completionHandler:^(id value, NSError *error) {
                then(!error && [value isKindOfClass:NSNumber.class] && [value boolValue]);
            }];
}

// Once the panel has closed the workspace owns the result, including a
// refusal, an error or a newer request. Never navigate to a local copy.
- (void)endChatHandoff {
    dispatch_block_t done = _chatDone;
    _chatDone = nil;
    _chatAttempt = nil;
    if (done)
        done();
}
- (void)chatUnavailable {
    if (!_chatAttempt)
        return;
    [self endChatHandoff];
    // A sheet stays with this window even if consent or a switch to another app took focus.
    if (_view.window)
        [self say:@"Chat not opened"
             text:@"Return to your workspace, check agent access, then choose Open chat again."
           button:@"OK" then:nil];
}
- (void)openThread:(NSString *)threadId then:(void (^)(BOOL))then {
    [self endChatHandoff];
    if (!_agents || (!_loaded && !_initialNavigation)) {
        then(NO);
        return;
    }
    NSString *attempt = _chatAttempt = NSUUID.UUID.UUIDString;
    _chatDone = ^{ then(YES); };
    __weak Workspace *weak = self;
    // Covers the macOS permission dialog, the connection, and a page that never answers.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 180 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (weak.chatAttempt == attempt)
            [weak chatUnavailable];
    });
    [self prepareChat:threadId attempt:attempt until:NSProcessInfo.processInfo.systemUptime + 5];
}
- (void)retryChat:(NSString *)threadId attempt:(NSString *)attempt until:(NSTimeInterval)deadline {
    __weak Workspace *weak = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 150 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (weak.chatAttempt == attempt)
            [weak prepareChat:threadId attempt:attempt until:deadline];
    });
}
- (void)prepareChat:(NSString *)threadId attempt:(NSString *)attempt until:(NSTimeInterval)deadline {
    // Activation, first commit and Nuxt's listener can all follow a notification.
    if (!self.inFront) {
        if (NSProcessInfo.processInfo.systemUptime < deadline)
            [self retryChat:threadId attempt:attempt until:deadline];
        else
            [self chatUnavailable];
        return;
    }
    __weak Workspace *weak = self;
    // No identifier or agent data is passed to the site while it asks for permission.
    [_web callAsyncJavaScript:
              @"if (location.origin !== origin || !window.__OR3_THIS_MAC__?.openPipe) return 'unavailable';"
               "document.__or3ChatAttempt = attempt;"
               "let answer, asked = false;"
               "const respond = value => { if (!asked) { asked = true; answer = value; } };"
               "dispatchEvent(new CustomEvent('or3-prepare-agent-chat', { detail: { respond } }));"
               "if (!asked) return 'legacy';"
               "const ready = await answer;"
               "return ready === true ? 'ready' : ready === false ? 'handled' : 'unavailable';"
                    arguments:@{@"origin" : _origin, @"attempt" : attempt}
                      inFrame:nil
               inContentWorld:WKContentWorld.pageWorld
            completionHandler:^(id value, NSError *error) {
                Workspace *self = weak;
                if (self.chatAttempt != attempt)
                    return;
                if (!error && [value isEqual:@"legacy"] && NSProcessInfo.processInfo.systemUptime < deadline) {
                    [self retryChat:threadId attempt:attempt until:deadline];
                    return;
                }
                if (!error && [value isEqual:@"handled"] && self.inFront) {
                    [self endChatHandoff];
                    return;
                }
                if (error || !([value isEqual:@"ready"] || [value isEqual:@"legacy"]) ||
                    !self.inFront || !self.pipes.count) {
                    [self chatUnavailable];
                    return;
                }
                [self deliverChat:threadId attempt:attempt];
            }];
}
- (void)deliverChat:(NSString *)threadId attempt:(NSString *)attempt {
    // A page can open a raw pipe and claim readiness. Only the connector
    // knows which pipe authenticated and can currently read this conversation.
    __weak Workspace *weak = self;
    [_connector chatPipe:threadId origin:_origin then:^(NSNumber *pipe) {
        Workspace *self = weak;
        if (self.chatAttempt != attempt)
            return;
        if (!pipe || ![self.pipes.allValues containsObject:pipe] || !self.inFront) {
            [self chatUnavailable];
            return;
        }
        [self.web callAsyncJavaScript:
                      @"if (location.origin !== origin || document.__or3ChatAttempt !== attempt) return false;"
                       "delete document.__or3ChatAttempt;"
                       "return !dispatchEvent(new CustomEvent('or3-open-agent-chat', { detail: threadId, cancelable: true }));"
                            arguments:@{@"origin" : self.origin, @"attempt" : attempt, @"threadId" : threadId}
                              inFrame:nil
                       inContentWorld:WKContentWorld.pageWorld
                    completionHandler:^(id value, NSError *error) {
                        if (weak.chatAttempt != attempt)
                            return;
                        if (error || ![value isEqual:@YES])
                            [weak chatUnavailable];
                        else
                            [weak endChatHandoff];
                    }];
    }];
}

// What the page may ask for
- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(Answer)reply {
    WKFrameInfo *frame = message.frameInfo;
    NSDictionary *m = message.body;
    NSString *no = @"OR3 couldn’t do that.";
    // Every frame can find this handler. Only the server's own top page is answered.
    if (message.webView != _web || !frame.mainFrame || ![frameOrigin(frame) isEqual:_origin] ||
        ![m isKindOfClass:NSDictionary.class]) {
        reply(nil, no);
        return;
    }
    NSString *cmd = m[@"cmd"];
    if ([cmd isEqual:@"showAgents"]) {
        [_ui workspaceShowAgents];
        reply(nil, nil);
    } else if ([cmd isEqual:@"look"]) {
        // Two names. The app's screens bring their own colours, so a page can't style them.
        NSString *mode = m[@"mode"], *theme = m[@"theme"];
        if (!matches(mode, @"^(light|dark)(-(medium|high)-contrast)?$") || (theme && !matches(theme, @"^[a-z][a-z0-9-]{0,63}$"))) {
            reply(nil, no);
            return;
        }
        [_ui workspaceLook:theme ? @{@"mode" : mode, @"theme" : theme} : @{@"mode" : mode}];
        reply(nil, nil);
    } else if (_agents && ([cmd isEqual:@"showBird"] || [cmd isEqual:@"showRename"])) {
        // The page may open a picker or a name. It cannot choose either, or read the result.
        NSString *bindingID = m[@"bindingId"];
        if (![bindingID isKindOfClass:NSString.class] || !bindingID.length || bindingID.length > 128 ||
            [bindingID rangeOfCharacterFromSet:[[NSCharacterSet characterSetWithCharactersInString:
                @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"] invertedSet]].location != NSNotFound) {
            reply(nil, no);
            return;
        }
        [_ui workspaceShow:[cmd isEqual:@"showBird"] ? @"bird" : @"rename" of:bindingID];
        reply(nil, nil);
    } else if ([cmd isEqual:@"signIn"] && _signIn) {
        [_ui workspaceSignIn];
        reply(nil, nil);
    } else if ([cmd isEqual:@"takeSignIn"]) {
        reply(_handed ?: NSNull.null, nil);
        _handed = nil;
    } else if (_agents && [m[@"id"] isKindOfClass:NSNumber.class])
        reply(nil, [self pipe:m] ? nil : no);
    else
        reply(nil, no);
}
- (BOOL)pipe:(NSDictionary *)m {
    NSNumber *page = m[@"id"], *pipe = _pipes[page];
    if ([m[@"cmd"] isEqual:@"open"]) {
        if (pipe || _pipes.count >= maxPipes)
            return NO;
        __weak Workspace *weak = self;
        __block NSNumber *mine;
        mine = [_connector openPipe:_origin
                              event:^(NSString *data, NSString *ended) {
                                  Workspace *self = weak;
                                  // The page that opened it may be gone, and its number in use again.
                                  if (!mine || ![self.pipes[page] isEqual:mine])
                                      return;
                                  if (ended)
                                      [self.pipes removeObjectForKey:page];
                                  [self.web callAsyncJavaScript:@"window.__or3MacPipe?.(id, data, ended)"
                                                      arguments:@{
                                                          @"id" : page,
                                                          @"data" : data ?: NSNull.null,
                                                          @"ended" : ended ?: NSNull.null
                                                      }
                                                        inFrame:nil
                                                 inContentWorld:WKContentWorld.pageWorld
                                              completionHandler:nil];
                              }];
        if (mine)
            _pipes[page] = mine;
        return mine != nil;
    }
    if (!pipe)
        return NO;
    if ([m[@"cmd"] isEqual:@"close"]) {
        [_pipes removeObjectForKey:page];
        [_connector closePipe:pipe];
        return YES;
    }
    NSString *data = m[@"data"];
    return [m[@"cmd"] isEqual:@"data"] && [data isKindOfClass:NSString.class] && data.length &&
           data.length <= maxFrame && [_connector pipe:pipe send:data];
}

// The verifier stays in this view, in an HttpOnly cookie for accounts or session storage for local chats.
// The browser only visits OpenRouter and its sign-in providers.
- (void)endOpenRouter {
    _openRouterAttempt++;
    [_cancelOpenRouterButton removeFromSuperview];
    _cancelOpenRouterButton = nil;
    if (_stopOpenRouter)
        _stopOpenRouter();
    _stopOpenRouter = nil;
}
- (void)cancelOpenRouter:(id)sender {
    [self endOpenRouter];
    [self load:@"/openrouter-callback?connection=incomplete"];
}
- (void)openRouter:(WKNavigationAction *)action {
    if (!action.sourceFrame.mainFrame || ![frameOrigin(action.sourceFrame) isEqual:_origin])
        return;
    [self endOpenRouter];
    NSURL *url = action.request.URL;
    NSDictionary *query = queryOf(url);
    NSString *challenge = query[@"code_challenge"], *state = query[@"state"];
    BOOL localKey = [query[@"callback_url"] isEqual:[_origin stringByAppendingString:@"/openrouter-callback"]];
    NSString *callback = localKey ? @"/openrouter-callback" : @"/api/openrouter/oauth";
    NSString *client = query[@"client_id"];
    // While the server was preparing the request the person may have switched apps. Leave them a way
    // to retry without bringing up a browser in the background or leaving Connect stuck.
    if (!self.inFront || ![action.request.HTTPMethod isEqual:@"GET"] || url.fragment || query.count != (client ? 5 : 4) ||
        (client && (!localKey || !matches(client, @"^[A-Za-z0-9._~-]{1,256}$"))) ||
        ![query[@"callback_url"] isEqual:[_origin stringByAppendingString:callback]] ||
        ![query[@"code_challenge_method"] isEqual:@"S256"] || !matches(challenge, @"^[A-Za-z0-9_-]{43}$") ||
        !matches(state, localKey ? @"^[a-f0-9]{32}$" : @"^[A-Za-z0-9_-]{43}$")) {
        [self cancelOpenRouter:nil];
        return;
    }
    // If the browser was left open, the person can still abandon this attempt from the app.
    NSButton *cancel = [NSButton buttonWithTitle:@"Cancel OpenRouter sign-in" target:self action:@selector(cancelOpenRouter:)];
    [cancel sizeToFit];
    [cancel setFrameOrigin:NSMakePoint(round(NSMidX(_view.bounds) - NSWidth(cancel.frame) / 2),
                                       NSMaxY(_view.bounds) - NSHeight(cancel.frame) - 12)];
    cancel.autoresizingMask = NSViewMinXMargin | NSViewMaxXMargin | NSViewMinYMargin;
    [_view addSubview:cancel];
    _cancelOpenRouterButton = cancel;
    NSUInteger mine = _openRouterAttempt;
    __weak Workspace *weak = self;
    _stopOpenRouter = [_ui workspaceOpenRouter:query then:^(NSString *code) {
        Workspace *home = weak;
        if (!home || mine != home.openRouterAttempt || !home.loaded || ![originOf(home.web.URL) isEqual:home.origin])
            return;
        if (!code) {
            [home cancelOpenRouter:nil];
            return;
        }
        [home endOpenRouter];
        // Include '+' in what gets escaped. The server would otherwise read it as a space.
        NSString *encoded = [code stringByAddingPercentEncodingWithAllowedCharacters:NSCharacterSet.alphanumericCharacterSet];
        [home load:[NSString stringWithFormat:@"%@?code=%@&state=%@", callback, encoded, state]];
    }];
}

- (void)webView:(WKWebView *)view didReceiveAuthenticationChallenge:(NSURLAuthenticationChallenge *)challenge
    completionHandler:(TrustAnswer)completion {
    if (!_localServer) {
        completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
        return;
    }
    [_localServer answer:challenge completion:^(NSURLSessionAuthChallengeDisposition disposition, NSURLCredential *credential) {
        completion(disposition, credential);
        // WebKit may report a rejected challenge as a cancelled navigation, which normally needs no UI.
        if (disposition == NSURLSessionAuthChallengeCancelAuthenticationChallenge &&
            challenge.protectionSpace.port == [NSURL URLWithString:self.origin].port.integerValue)
            [self failed:@"unreachable"];
    }];
}

// Where the page may go
- (void)webView:(WKWebView *)view
    decidePolicyForNavigationAction:(WKNavigationAction *)action
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSURL *url = action.request.URL;
    if (action.shouldPerformDownload) {
        decide(WKNavigationActionPolicyDownload);
        return;
    }
    // A new window is answered below. Other frames are the page's own business and its content policy's.
    if (!action.targetFrame || !action.targetFrame.mainFrame || [originOf(url) isEqual:_origin] ||
        [url.absoluteString isEqual:@"about:blank"]) {
        decide(WKNavigationActionPolicyAllow);
        return;
    }
    decide(WKNavigationActionPolicyCancel);
    if (action.navigationType == WKNavigationTypeOther && [originOf(url) isEqual:@"https://openrouter.ai"] &&
        [url.path isEqual:@"/auth"])
        [self openRouter:action];
    else if (action.navigationType == WKNavigationTypeLinkActivated)
        [self outside:url];
    else if (isGoogle(url))
        [self google:url];
    else if (visitable(url)) {
        [_trip close];
        _trip = [[Trip alloc] initFrom:self request:action.request];
    }
}
- (void)outside:(NSURL *)url {
    if (secure(url) || [originOf(url) isEqual:_origin] || [url.scheme.lowercaseString isEqual:@"mailto"])
        openOutside(url);
}
- (void)returned:(NSURLRequest *)request {
    [_web loadRequest:request];
}
- (void)say:(NSString *)title text:(NSString *)text button:(NSString *)button then:(dispatch_block_t)then {
#ifdef OR3_CHECK
    NSLog(@"CHECK say %@", title);
#else
    NSAlert *alert = [NSAlert new];
    alert.messageText = title;
    alert.informativeText = text;
    [alert addButtonWithTitle:button];
    if (then)
        [alert addButtonWithTitle:@"Cancel"];
    [alert beginSheetModalForWindow:_view.window
                  completionHandler:^(NSModalResponse answer) {
                      if (then && answer == NSAlertFirstButtonReturn)
                          then();
                  }];
#endif
}
- (void)google:(NSURL *)url {
    // Coming back to an account provider means someone is signing in, and we have a better way.
    for (NSURLQueryItem *item in [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO].queryItems)
        if (_signIn && [item.name isEqual:@"redirect_uri"] &&
            ![originOf([NSURL URLWithString:item.value ?: @""]) isEqual:_origin]) {
            [_ui workspaceSignIn];
            return;
        }
    NSString *host = hostOf(_origin);
    [self say:@"Google only signs in from a browser"
         text:[NSString stringWithFormat:@"Do this at %@ in your browser. It then works here too.", host]
       button:@"Open browser"
         then:^{
             openOutside([NSURL URLWithString:self.origin]);
         }];
}
- (void)tripFailed:(NSString *)host {
    [self say:[NSString stringWithFormat:@"Can’t reach %@", host]
         text:@"Check your connection and try again."
       button:@"OK"
         then:nil];
}
- (WKWebView *)webView:(WKWebView *)view
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)action
                    windowFeatures:(WKWindowFeatures *)features {
    NSURL *url = action.request.URL;
    // A file the page made exists only here, so it can't be opened anywhere else.
    if ([@[ @"blob", @"data" ] containsObject:url.scheme.lowercaseString ?: @""])
        [view startDownloadUsingRequest:action.request
                      completionHandler:^(WKDownload *download) {
                          download.delegate = self;
                      }];
    else
        [self outside:url];
    return nil;
}
- (void)webView:(WKWebView *)view
    decidePolicyForNavigationResponse:(WKNavigationResponse *)response
                      decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    NSHTTPURLResponse *http = (id)response.response;
    BOOL isHttp = [http isKindOfClass:NSHTTPURLResponse.class];
    NSString *disposition = isHttp ? [http valueForHTTPHeaderField:@"Content-Disposition"] : nil;
    if ([disposition.lowercaseString hasPrefix:@"attachment"] || !response.canShowMIMEType)
        decide(WKNavigationResponsePolicyDownload);
    else if (response.forMainFrame && isHttp && http.statusCode >= 502 && http.statusCode <= 504) {
        decide(WKNavigationResponsePolicyCancel);
        [self failed:@"unreachable"];
    } else
        decide(WKNavigationResponsePolicyAllow);
}
- (void)webView:(WKWebView *)view didStartProvisionalNavigation:(WKNavigation *)navigation {
    if (navigation != _initialNavigation)
        [self chatUnavailable];
    [self endOpenRouter];
}
- (void)webView:(WKWebView *)view didCommitNavigation:(WKNavigation *)navigation {
    if (navigation != _initialNavigation)
        [self chatUnavailable];
    _initialNavigation = nil;
    [self dropPipes];
    [_spinner stopAnimation:nil];
    _web.hidden = NO;
    [_ui workspacePainted];
    _loaded = YES;
}
- (void)failed:(NSString *)problem {
    [_spinner stopAnimation:nil];
    // The answer throws this view away, so let WebKit finish with it first.
    dispatch_async(dispatch_get_main_queue(), ^{
        [self.ui workspaceFailed:problem];
    });
}
- (void)webView:(WKWebView *)view
    didFailProvisionalNavigation:(WKNavigation *)navigation
                       withError:(NSError *)error {
    // Anything else is a page that turned into a download, or one we stopped.
    if ([error.domain isEqual:NSURLErrorDomain] && error.code != NSURLErrorCancelled)
        [self failed:problemOf(error)];
}
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
    [self chatUnavailable];
    [self dropPipes];
    [view reload];
}

// Files, questions and the microphone use macOS's own panels
- (void)webView:(WKWebView *)view
     navigationAction:(WKNavigationAction *)action
    didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}
- (void)webView:(WKWebView *)view
    navigationResponse:(WKNavigationResponse *)response
     didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}
- (void)download:(WKDownload *)download
    decideDestinationUsingResponse:(NSURLResponse *)response
                 suggestedFilename:(NSString *)name
                 completionHandler:(void (^)(NSURL *))completion {
#ifdef OR3_CHECK
    NSLog(@"CHECK download %@", name);
    completion(nil);
#else
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = name.lastPathComponent;
    [panel beginSheetModalForWindow:_view.window
                  completionHandler:^(NSModalResponse answer) {
                      completion(answer == NSModalResponseOK ? [self place:download at:panel.URL] : nil);
                  }];
#endif
}
- (NSURL *)place:(WKDownload *)download at:(NSURL *)chosen {
    NSArray<NSURL *> *places = placesFor(chosen);
    if (places)
        [_saving setObject:places forKey:download];
    else
        [self notSaved:chosen];
    return places[0];
}
- (void)notSaved:(NSURL *)file {
    [self say:[NSString stringWithFormat:@"Couldn’t save %@", file.lastPathComponent]
         text:@"Try downloading it again."
       button:@"OK"
         then:nil];
}
- (void)downloadDidFinish:(WKDownload *)download {
    NSArray<NSURL *> *places = [_saving objectForKey:download];
    [_saving removeObjectForKey:download];
    if (places && !putInPlace(places, true))
        [self notSaved:places[1]];
    else if (places)
        agentSaved(places[1]);
}
- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)resume {
    // Without a place it was cancelled in the panel.
    NSArray<NSURL *> *places = [_saving objectForKey:download];
    [_saving removeObjectForKey:download];
    if (!places)
        return;
    putInPlace(places, false);
    [self notSaved:places[1]];
}
- (void)webView:(WKWebView *)view
    runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
              initiatedByFrame:(WKFrameInfo *)frame
             completionHandler:(void (^)(NSArray<NSURL *> *))completion {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.canChooseDirectories = parameters.allowsDirectories;
    [panel beginSheetModalForWindow:_view.window
                  completionHandler:^(NSModalResponse answer) {
                      completion(answer == NSModalResponseOK ? panel.URLs : nil);
                  }];
}
- (NSAlert *)alert:(NSString *)message cancel:(BOOL)cancel {
    NSAlert *alert = [NSAlert new];
    // Named after the server, so a page can't pass for macOS or for the app itself.
    alert.messageText = [hostOf(_origin) stringByAppendingString:@" says"];
    alert.informativeText = message.length > 2000 ? [message substringToIndex:2000] : message;
    [alert addButtonWithTitle:@"OK"];
    if (cancel)
        [alert addButtonWithTitle:@"Cancel"];
    return alert;
}
- (void)webView:(WKWebView *)view
    runJavaScriptAlertPanelWithMessage:(NSString *)message
                      initiatedByFrame:(WKFrameInfo *)frame
                     completionHandler:(void (^)(void))completion {
    [[self alert:message cancel:NO] beginSheetModalForWindow:_view.window
                                           completionHandler:^(NSModalResponse answer) {
                                               completion();
                                           }];
}
- (void)webView:(WKWebView *)view
    runJavaScriptConfirmPanelWithMessage:(NSString *)message
                        initiatedByFrame:(WKFrameInfo *)frame
                       completionHandler:(void (^)(BOOL))completion {
    [[self alert:message cancel:YES] beginSheetModalForWindow:_view.window
                                            completionHandler:^(NSModalResponse answer) {
                                                completion(answer == NSAlertFirstButtonReturn);
                                            }];
}
- (void)webView:(WKWebView *)view
    runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt
                              defaultText:(NSString *)value
                         initiatedByFrame:(WKFrameInfo *)frame
                        completionHandler:(void (^)(NSString *))completion {
    NSAlert *alert = [self alert:prompt cancel:YES];
    NSTextField *field = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 260, 24)];
    field.stringValue = value ?: @"";
    alert.accessoryView = field;
    alert.window.initialFirstResponder = field;
    [alert beginSheetModalForWindow:_view.window
                  completionHandler:^(NSModalResponse answer) {
                      completion(answer == NSAlertFirstButtonReturn ? field.stringValue : nil);
                  }];
}
- (void)webView:(WKWebView *)view
    requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin
                          initiatedByFrame:(WKFrameInfo *)frame
                                      type:(WKMediaCaptureType)type
                           decisionHandler:(void (^)(WKPermissionDecision))decide {
    // The app has no camera permission to give.
    decide(type == WKMediaCaptureTypeMicrophone && frame.mainFrame ? WKPermissionDecisionPrompt
                                                                   : WKPermissionDecisionDeny);
}
@end
