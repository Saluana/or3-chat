#import "shell.h"
#import <LocalAuthentication/LocalAuthentication.h>

// No message handler, user script, history store or shared cookie jar connects these surfaces to the workspace.
@interface LocalAccess : NSObject <NSURLSessionTaskDelegate, WKNavigationDelegate, NSWindowDelegate>
@property(weak) LocalServer *server;
@property(weak) NSWindow *parent;
@property NSString *origin;
@property(copy) void (^then)(BOOL);
@property LAContext *auth;
@property NSURLSession *session;
@property NSWindow *dashboard;
@property WKWebView *web;
@property NSAlert *sheet;
@property NSArray<NSString *> *values;
@property NSInteger copied;
@property BOOL invites;
@end

@implementation LocalAccess
- (BOOL)current {
    return _origin && [_origin isEqual:_server.origin] && (_parent.visible || _dashboard.visible);
}
- (void)answer:(BOOL)success {
    void (^reply)(BOOL) = _then;
    _then = nil;
    if (reply)
        reply(success);
}
- (void)dismissCredentials {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    NSAlert *sheet = _sheet;
    _values = nil;
    _sheet = nil;
    if (sheet.window.sheetParent)
        [_parent endSheet:sheet.window];
    sheet.accessoryView = nil;
}
- (void)clearCopy {
    // Leave anything copied subsequently, including from a different OR3 window, untouched.
    if (_copied && NSPasteboard.generalPasteboard.changeCount == _copied)
        [NSPasteboard.generalPasteboard clearContents];
    _copied = 0;
}
- (void)close {
    _origin = nil;
    [_auth invalidate];
    _auth = nil;
    [_session invalidateAndCancel];
    _session = nil;
    [self dismissCredentials];
    [self clearCopy];
    _web.navigationDelegate = nil;
    [_web stopLoading];
    _web = nil;
    _dashboard.delegate = nil;
    [_dashboard close];
    _dashboard = nil;
    [self answer:NO];
}
- (void)copyField:(NSButton *)button {
    if (!self.current || !_sheet || button.tag >= _values.count)
        return;
    NSPasteboardItem *item = [NSPasteboardItem new];
    [item setString:@"" forType:@"org.nspasteboard.ConcealedType"];
    [item setString:@"" forType:@"org.nspasteboard.TransientType"];
    [item setString:_values[button.tag] forType:NSPasteboardTypeString];
    NSPasteboard *board = NSPasteboard.generalPasteboard;
    [board prepareForNewContentsWithOptions:NSPasteboardContentsCurrentHostOnly];
    if (![board writeObjects:@[ item ]]) {
        NSBeep();
        return;
    }
    for (NSView *view in _sheet.accessoryView.subviews)
        if ([view isKindOfClass:NSButton.class])
            [(NSButton *)view setTitle:view == button ? @"Copied" : @"Copy"];
    NSInteger count = _copied = board.changeCount;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self.copied == count)
            [self clearCopy];
    });
}
- (void)resigned:(NSNotification *)note {
    [self dismissCredentials];
}
- (void)showCredentials:(NSDictionary *)values {
    _values = @[ values[@"email"], values[@"password"], values[@"adminUsername"], values[@"adminPassword"] ];
    NSArray *labels = @[ @"Owner email", @"Owner password", @"Admin username", @"Admin password" ];
    _sheet = [NSAlert new];
    _sheet.messageText = @"Local server credentials";
    _sheet.informativeText = @"These are the original sign-in details. Passwords you changed later won’t appear here. "
                              "This window closes in a minute. Copied details clear after a minute.";
    [_sheet addButtonWithTitle:@"Done"];
    NSView *fields = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 480, 276)];
    for (NSInteger i = 0; i < labels.count; i++) {
        CGFloat top = NSHeight(fields.bounds) - i * 69;
        NSTextField *label = [NSTextField labelWithString:labels[i]];
        label.font = [NSFont boldSystemFontOfSize:NSFont.systemFontSize];
        label.frame = NSMakeRect(0, top - 20, 380, 20);
        [fields addSubview:label];
        NSTextField *detail = [NSTextField wrappingLabelWithString:_values[i]];
        detail.font = [NSFont monospacedSystemFontOfSize:13 weight:NSFontWeightRegular];
        detail.lineBreakMode = NSLineBreakByCharWrapping;
        detail.selectable = NO; // All copies use the time-limited local pasteboard above.
        detail.frame = NSMakeRect(0, top - 60, 388, 38);
        [fields addSubview:detail];
        NSButton *copy = [NSButton buttonWithTitle:@"Copy" target:self action:@selector(copyField:)];
        copy.tag = i;
        copy.accessibilityLabel = [@"Copy " stringByAppendingString:labels[i]];
        copy.frame = NSMakeRect(392, top - 48, 88, 32);
        [fields addSubview:copy];
    }
    _sheet.accessoryView = fields;
    __weak LocalAccess *weak = self;
    [_sheet beginSheetModalForWindow:_parent completionHandler:^(NSModalResponse result) {
        [weak dismissCredentials];
    }];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(resigned:)
                                               name:NSApplicationDidResignActiveNotification object:nil];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [weak dismissCredentials];
    });
    [self answer:YES];
}

- (void)openDashboard:(NSHTTPCookie *)cookie {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    config.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    _web = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 1080, 740) configuration:config];
    _web.navigationDelegate = self;
    [config.websiteDataStore.httpCookieStore setCookie:cookie completionHandler:^{
        if (!self.current) {
            [self close];
            return;
        }
        NSString *path = self.invites ? @"/admin/registration?tab=invitations" : @"/admin";
        NSURL *url = [NSURL URLWithString:[self.origin stringByAppendingString:path]];
        [self.web loadRequest:[NSURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                          timeoutInterval:20]];
    }];
}
- (void)login:(NSDictionary *)credentials {
    NSURL *url = [NSURL URLWithString:[_origin stringByAppendingString:@"/api/admin/auth/login"]];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    request.HTTPMethod = @"POST";
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    [request setValue:_origin forHTTPHeaderField:@"Origin"];
    [request setValue:@"admin" forHTTPHeaderField:@"X-OR3-Admin-Intent"];
    [request setValue:[_origin stringByAppendingString:@"/admin/login"] forHTTPHeaderField:@"Referer"];
    request.HTTPBody = [NSJSONSerialization dataWithJSONObject:@{
        @"username" : credentials[@"adminUsername"], @"password" : credentials[@"adminPassword"]
    } options:0 error:nil];
    NSURLSessionConfiguration *settings = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    settings.HTTPCookieStorage = nil;
    settings.URLCredentialStorage = nil;
    settings.URLCache = nil;
    settings.timeoutIntervalForResource = 15;
    _session = [NSURLSession sessionWithConfiguration:settings delegate:self delegateQueue:NSOperationQueue.mainQueue];
    [[_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        self.session = nil;
        NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
        if (self.current && !error && [http.URL isEqual:url] && http.statusCode == 200) {
            // Only the server's HTTP-only admin cookie may enter the isolated HTTPS store.
            NSString *header = [http valueForHTTPHeaderField:@"Set-Cookie"];
            if (header.length) {
                NSDictionary *fields = @{@"Set-Cookie" : [header stringByAppendingString:@"; Secure"]};
                for (NSHTTPCookie *cookie in [NSHTTPCookie cookiesWithResponseHeaderFields:fields forURL:url])
                    if ([cookie.name isEqual:@"__Host-or3_admin"] && cookie.value.length && cookie.secure && cookie.HTTPOnly &&
                        [cookie.path isEqual:@"/"] && [cookie.domain isEqual:url.host]) {
                        [self openDashboard:cookie];
                        return;
                    }
            }
        }
        [self close];
    }] resume];
    [_session finishTasksAndInvalidate];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
             completionHandler:(void (^)(NSURLRequest *))completion {
    completion(nil);
}
- (void)trust:(NSURLAuthenticationChallenge *)challenge completion:(TrustAnswer)completion {
    NSURLProtectionSpace *space = challenge.protectionSpace;
    if (!self.current || ![space.authenticationMethod isEqual:NSURLAuthenticationMethodServerTrust] ||
        ![space.host isEqual:@"127.0.0.1"])
        completion(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
    else
        [_server answer:challenge completion:completion];
}
- (void)URLSession:(NSURLSession *)session didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge
    completionHandler:(TrustAnswer)completion {
    [self trust:challenge completion:completion];
}
- (void)webView:(WKWebView *)view didReceiveAuthenticationChallenge:(NSURLAuthenticationChallenge *)challenge
    completionHandler:(TrustAnswer)completion {
    [self trust:challenge completion:completion];
}
- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSURL *url = action.request.URL;
    BOOL allow = self.current && action.targetFrame.mainFrame && !action.shouldPerformDownload &&
        [originOf(url) isEqual:_origin] && ([url.path isEqual:@"/admin"] || [url.path hasPrefix:@"/admin/"]);
    decide(allow ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
    if (!allow && !_dashboard && action.targetFrame.mainFrame)
        [self close];
}
- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response
    decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    NSHTTPURLResponse *http = (NSHTTPURLResponse *)response.response;
    BOOL allow = self.current && response.isForMainFrame && [http isKindOfClass:NSHTTPURLResponse.class] &&
        [originOf(http.URL) isEqual:_origin] && http.statusCode == 200 && [http.MIMEType isEqual:@"text/html"];
    decide(allow ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
    if (!allow && !_dashboard && response.isForMainFrame)
        [self close];
}
- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    if (_dashboard)
        return;
    if (!self.current || ![originOf(view.URL) isEqual:_origin] || [view.URL.path isEqual:@"/admin/login"]) {
        [self close];
        return;
    }
    NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                              NSWindowStyleMaskResizable | NSWindowStyleMaskMiniaturizable;
    _dashboard = [[NSWindow alloc] initWithContentRect:view.bounds styleMask:style backing:NSBackingStoreBuffered defer:NO];
    _dashboard.releasedWhenClosed = NO;
    _dashboard.delegate = self;
    _dashboard.title = @"OR3 · Local server admin";
    _dashboard.contentView = view;
    [_dashboard center];
    [_dashboard makeKeyAndOrderFront:nil];
    [self answer:YES];
}
- (void)windowWillClose:(NSNotification *)note {
    _dashboard = nil;
    [self close];
}
- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self close];
}
- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self close];
}
- (void)start:(BOOL)admin read:(NSDictionary *(^)(void))read {
    _auth = [LAContext new];
    LAPolicy policy = LAPolicyDeviceOwnerAuthentication;
    if (!self.current || !_parent.keyWindow || _parent.attachedSheet || ![_auth canEvaluatePolicy:policy error:nil]) {
        [self close];
        return;
    }
    NSString *reason = admin ? @"open the admin dashboard for your local OR3 server" :
                               @"show the owner and admin credentials for your local OR3 server";
    [_auth evaluatePolicy:policy localizedReason:reason reply:^(BOOL authorized, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            self.auth = nil;
            if (!authorized || !self.current) {
                [self close];
                return;
            }
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                NSDictionary *values = read();
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (!values || !self.current || !self.parent.keyWindow || self.parent.attachedSheet)
                        [self close];
                    else if (admin)
                        [self login:values];
                    else
                        [self showCredentials:values];
                });
            });
        });
    }];
}
@end

dispatch_block_t beginLocalAccess(LocalServer *server, NSString *action, NSWindow *window,
                                  NSDictionary *(^read)(void), void (^then)(BOOL)) {
    LocalAccess *access = [LocalAccess new];
    access.parent = window;
    access.server = server;
    access.origin = server.origin;
    access.then = then;
    access.invites = [action isEqual:@"invite"];
    [access start:access.invites || [action isEqual:@"admin"] read:read];
    return ^{ [access close]; };
}
