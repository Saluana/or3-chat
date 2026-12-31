// The real shell, server and workspace code around a real WKWebView, for panel.test.mjs. Only the connector, the saved
// settings and anything that isn't on this Mac are made up. Off screen, and nothing is kept.
#include <stdbool.h>
#define checkServer checkHere
#define findLocalServers findHere
#import "../src/native.m"
#undef findLocalServers
#undef checkServer
void findLocalServers(NSArray<NSNumber *> *ports, void (^then)(NSArray *));
void findHere(NSArray<NSNumber *> *ports, void (^then)(NSArray *)) {
    // Only ask this test's own servers, even if somebody is running OR3 on a default port.
    NSData *data = [NSProcessInfo.processInfo.environment[@"PORTS"] dataUsingEncoding:NSUTF8StringEncoding];
    findLocalServers([NSJSONSerialization JSONObjectWithData:data options:0 error:nil], then);
}
void checkServer(NSString *origin, void (^then)(NSDictionary *));
void checkHere(NSString *origin, void (^then)(NSDictionary *)) {
    if ([origin hasPrefix:@"http://127.0.0.1:"])
        checkServer(origin, then);
    else
        dispatch_async(dispatch_get_main_queue(), ^{
            then(@{@"origin" : origin, @"problem" : @"unreachable"});
        });
}
void or3_exit(void) { exit(0); }
static NSString *env(NSString *name) { return NSProcessInfo.processInfo.environment[name]; }

@interface Kept : NSObject
@property NSMutableDictionary *values;
@end
@implementation Kept
- (id)objectForKey:(NSString *)key { return _values[key]; }
- (NSString *)stringForKey:(NSString *)key { return _values[key]; }
- (NSDictionary *)dictionaryForKey:(NSString *)key { return [_values[key] isKindOfClass:NSDictionary.class] ? _values[key] : nil; }
- (NSData *)dataForKey:(NSString *)key { return nil; }
- (BOOL)boolForKey:(NSString *)key { return [_values[key] boolValue]; }
- (void)setObject:(id)value forKey:(NSString *)key { _values[key] = value; }
- (void)removeObjectForKey:(NSString *)key { [_values removeObjectForKey:key]; }
@end
static Kept *kept;
NSUserDefaults *preferences(void) { return (id)kept; }

/// Set to hold back the list of linked devices, as a busy connector would.
static dispatch_block_t devicesAnswer;
static BOOL holdDevices;
static NSUInteger questions;
@implementation Connector
- (BOOL)ready { return YES; }
- (void)start {}
- (void)stop {}
- (void)power:(NSString *)state {}
- (void)pause:(BOOL)paused {}
- (void)refresh {}
- (void)resetWindow {}
- (void)window:(NSDictionary *)message reply:(Answer)reply event:(Event)event { reply(nil, @"Not here."); }
- (void)relay:(NSString *)url of:(NSString *)server {}
- (void)devices:(void (^)(NSArray *))then {
    if (holdDevices)
        devicesAnswer = ^{
            then(@[ @{@"thisMac" : @NO} ]);
        };
    else
        then(@[]);
}
- (NSNumber *)openPipe:(NSString *)origin event:(PipeEvent)event { return nil; }
- (void)chatPipe:(NSString *)threadId origin:(NSString *)origin then:(void (^)(NSNumber *))then { then(nil); }
- (BOOL)pipe:(NSNumber *)pipe send:(NSString *)data { return NO; }
- (void)closePipe:(NSNumber *)pipe {}
@end
static void (*realAsk)(id, SEL, NSDictionary *, void (^)(BOOL));
static void countAsk(id me, SEL name, NSDictionary *prompt, void (^then)(BOOL)) {
    questions++;
    realAsk(me, name, prompt, then);
}

static NSMutableArray *sent;
@interface Test : NSObject <WKScriptMessageHandlerWithReply, WKURLSchemeHandler>
@end
@implementation Test
/// What the test does outside the page: a click beside the panel, a menu, or the browser coming back.
- (id)act:(NSString *)step {
    NSRange space = [step rangeOfString:@" "];
    NSString *name = space.length ? [step substringToIndex:space.location] : step;
    NSString *value = space.length ? [step substringFromIndex:space.location + 1] : nil;
    NSString *signIn = [directory stringByAppendingPathComponent:@"sign-in"];
    NSString *signedIn = [directory stringByAppendingPathComponent:@"signed-in"];
    if ([name isEqual:@"state"])
        return @{
            @"origin" : shell.origin,
            @"saved" : kept.values[@"workspace"] ?: @"",
            @"front" : !shell.view.hidden ? shell.panel ? @"panel" : @"screens" : shell.workspace ? @"workspace" : @"nothing",
            @"sent" : sent.copy,
            @"browser" : [NSString stringWithContentsOfFile:signIn encoding:NSUTF8StringEncoding error:nil] ?: @"",
            @"returnWaits" : @([NSFileManager.defaultManager fileExistsAtPath:signedIn]),
            @"loaded" : @(shell.workspace.inFront && ![(WKWebView *)[shell.workspace valueForKey:@"web"] isLoading]),
            @"path" : [[shell.workspace valueForKey:@"web"] URL].path ?: @"",
            @"devicesWait" : @(devicesAnswer != nil),
            @"questions" : @(questions),
            @"manifest" : @([NSFileManager.defaultManager fileExistsAtPath:[directory stringByAppendingString:@".local-server/server.json"]]),
            @"signedIn" : @([NSFileManager.defaultManager fileExistsAtPath:[env(@"RESOURCES") stringByAppendingPathComponent:@"signed-in-cookie"]]),
            @"stopped" : @([NSFileManager.defaultManager fileExistsAtPath:[env(@"RESOURCES") stringByAppendingPathComponent:@"stopped"]])
        };
    if ([name isEqual:@"crash-local"])
        [(NSTask *)[shell.localServer valueForKey:@"task"] terminate];
    else if ([name isEqual:@"beside"])
        [shell.backdrop mouseDown:NSApp.currentEvent];
    else if ([name isEqual:@"view"] || [name isEqual:@"switch-menu"]) {
        NSMenu *menu = [NSApp.mainMenu itemWithTitle:@"View"].submenu;
        [menu update];
        NSInteger index = [menu indexOfItemWithTitle:[name isEqual:@"switch-menu"] ? @"Switch Server…" : hostOf(shell.origin)];
        if (index < 0 || ![menu itemAtIndex:index].enabled)
            return @NO;
        [menu performActionForItemAtIndex:index];
    } else if ([name isEqual:@"open"])
        [shell show:nil];
    else if ([name isEqual:@"screen"])
        [shell screen:value];
    else if ([name isEqual:@"rebuild"]) {
        [shell.workspace close];
        shell.workspace = nil;
        [shell screen:value];
    } else if ([name isEqual:@"page-sign-in"])
        [shell workspaceSignIn];
    else if ([name isEqual:@"return"])
        [value writeToFile:signedIn atomically:YES encoding:NSUTF8StringEncoding error:nil];
    else if ([name isEqual:@"hold-devices"])
        holdDevices = YES;
    else if ([name isEqual:@"answer-devices"])
        devicesAnswer();
    else
        return @NO;
    return @YES;
}
- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(Answer)reply {
    if ([message.name isEqual:@"or3"]) {
        NSString *action = message.body[@"action"];
        if ([message.body[@"cmd"] isEqual:@"server"] && ![action isEqual:@"status"])
            [sent addObject:[@[ action, message.body[@"address"] ?: @"" ] componentsJoinedByString:@" "]];
        [shell userContentController:controller didReceiveScriptMessage:message replyHandler:reply];
        return;
    }
    NSString *step = message.body;
    if ([step isEqual:@"sign-out"]) {
        WKWebView *web = [shell.workspace valueForKey:@"web"];
        [web callAsyncJavaScript:@"return (await fetch('/api/basic-auth/sign-out',{ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status"
                       arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld
               completionHandler:^(id value, NSError *error) { reply(value ?: @(-error.code), nil); }];
        return;
    }
    if ([step isEqual:@"access-cookie"]) {
        WKWebView *web = [shell.workspace valueForKey:@"web"];
        if (!web)
            return reply(@NO, nil);
        [web.configuration.websiteDataStore.httpCookieStore getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
            for (NSHTTPCookie *cookie in cookies)
                if ([cookie.name hasPrefix:@"__Host-or3_access"] && cookie.secure && cookie.HTTPOnly &&
                    [cookie.domain isEqual:@"127.0.0.1"])
                    return reply(@YES, nil);
            reply(@NO, nil);
        }];
        return;
    }
    if ([step hasPrefix:@"done "]) {
        reply(nil, nil);
        printf("%s\n", [step substringFromIndex:5].UTF8String);
        exit(0);
    }
    reply([self act:step], nil);
}
- (void)webView:(WKWebView *)view startURLSchemeTask:(id<WKURLSchemeTask>)task {
    BOOL script = [task.request.URL.path isEqual:@"/page.js"];
    NSData *data = script ? [NSData dataWithContentsOfFile:env(@"PAGE")]
                          : [@"<!doctype html><meta charset=utf-8><div id=app></div><script src=/page.js></script>"
                                dataUsingEncoding:NSUTF8StringEncoding];
    [task didReceiveResponse:[[NSHTTPURLResponse alloc]
                                  initWithURL:task.request.URL
                                   statusCode:200
                                  HTTPVersion:@"HTTP/1.1"
                                 headerFields:@{@"Content-Type" : script ? @"text/javascript" : @"text/html"}]];
    [task didReceiveData:data];
    [task didFinish];
}
- (void)webView:(WKWebView *)view stopURLSchemeTask:(id<WKURLSchemeTask>)task {}
@end

int main(void) {
    @autoreleasepool {
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyAccessory];
        directory = env(@"OR3_AGENT_DATA_DIR");
        sent = [NSMutableArray new];
        kept = [Kept new];
        kept.values = [@{@"workspace" : env(@"SITE"), @"siteOrigin" : env(@"SITE"), @"signsIn" : env(@"SITE")} mutableCopy];
        realAsk = (void *)method_setImplementation(class_getInstanceMethod(Shell.class, @selector(ask:then:)), (IMP)countAsk);
        Test *test = [Test new];
        WKWebViewConfiguration *configuration = [WKWebViewConfiguration new];
        configuration.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
        [configuration setURLSchemeHandler:test forURLScheme:@"tauri"];
        WKUserContentController *controller = configuration.userContentController;
        for (NSString *name in @[ @"or3", @"test" ])
            [controller addScriptMessageHandlerWithReply:test contentWorld:WKContentWorld.pageWorld name:name];
        NSString *bridge = [NSString stringWithContentsOfFile:env(@"BRIDGE") encoding:NSUTF8StringEncoding error:nil];
        [controller addUserScript:[[WKUserScript alloc] initWithSource:bridge
                                                         injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                      forMainFrameOnly:YES]];
        [controller addUserScript:[[WKUserScript alloc]
                                        initWithSource:[@"window.__test=" stringByAppendingString:env(@"TEST")]
                                         injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                      forMainFrameOnly:YES]];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(-20000, -20000, 1180, 820)
                                                       styleMask:NSWindowStyleMaskTitled
                                                         backing:NSBackingStoreBuffered
                                                           defer:NO];
        WKWebView *view = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:configuration];
        [window.contentView addSubview:view];
        shell = [Shell new];
        shell.view = view;
        shell.connector = [Connector new];
        shell.connector.ui = shell;
        shell.workspaceScript = [NSString stringWithContentsOfFile:env(@"WORKSPACE") encoding:NSUTF8StringEncoding error:nil];
        [shell configureLocalServer:env(@"RESOURCES")];
        shell.origin = env(@"SITE");
        [view addObserver:shell forKeyPath:@"URL" options:0 context:nil];
        NSApp.mainMenu = [NSMenu new];
        [NSApp.mainMenu addItemWithTitle:@"OR3" action:nil keyEquivalent:@""].submenu = [NSMenu new];
        [NSApp.mainMenu addItemWithTitle:@"View" action:nil keyEquivalent:@""].submenu = [[NSMenu alloc] initWithTitle:@"View"];
        [shell appMenu];
        offScreen();
        [shell showWorkspace];
        [shell showAgents];
        [view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"tauri://localhost/agents/this-mac#or3-mac=settings&server"]]];
        [NSApp run];
    }
}
