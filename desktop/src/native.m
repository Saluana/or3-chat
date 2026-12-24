#import "shell.h"
#import <ServiceManagement/ServiceManagement.h>
#import <UserNotifications/UserNotifications.h>
#import <objc/runtime.h>
#import <sys/file.h>
#import <sys/stat.h>

@interface Shell : NSObject <WKScriptMessageHandlerWithReply, ConnectorUI, UNUserNotificationCenterDelegate>
@property WKWebView *view;
@property Connector *connector;
@property NSStatusItem *tray;
@property NSMenuItem *state, *pause;
@property NSDictionary *snapshot;
@property id activity;
@property BOOL quitting, didStop;
@end
static Shell *shell;
static NSString *directory;
#ifdef OR3_UPDATER
static NSString *updateReady;
bool or3_updates_enabled(void) {
    return [NSUserDefaults.standardUserDefaults boolForKey:@"automaticUpdates"];
}
void or3_update_ready(const char *version) {
    NSString *ready = @(version);
    dispatch_async(dispatch_get_main_queue(), ^{
        updateReady = ready;
    });
}
#endif
NSString *dataDirectory(void) { return directory; }

bool or3_claim(void) {
    @autoreleasepool {
        NSDictionary *env = NSProcessInfo.processInfo.environment;
        NSString *home = env[@"HOME"] ?: NSHomeDirectory();
        directory = [env[@"OR3_AGENT_DATA_DIR"] length]
                        ? env[@"OR3_AGENT_DATA_DIR"]
                        : [home stringByAppendingPathComponent:@".or3/agent-connector"];
        if (!directory.isAbsolutePath)
            directory =
                [NSFileManager.defaultManager.currentDirectoryPath stringByAppendingPathComponent:directory];
#ifdef OR3_CHECK
        if (!env[@"OR3_AGENT_DATA_DIR"] || ![directory hasPrefix:@"/private/tmp/"] ||
            ![home hasPrefix:@"/private/tmp/"])
            return false;
#endif
        [NSFileManager.defaultManager createDirectoryAtPath:directory
                                withIntermediateDirectories:YES
                                                 attributes:@{
                                                     NSFilePosixPermissions : @0700
                                                 }
                                                      error:nil];
        struct stat st;
        if (lstat(directory.fileSystemRepresentation, &st) || !S_ISDIR(st.st_mode) ||
            st.st_uid != geteuid() || (st.st_mode & 077))
            return false;
        NSString *lock = [directory stringByAppendingPathComponent:@"mac.lock"];
        int fd = open(lock.fileSystemRepresentation, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0600);
        if (fd < 0)
            return false;
        if (flock(fd, LOCK_EX | LOCK_NB) == 0)
            return true;
        [NSDistributedNotificationCenter.defaultCenter
            postNotificationName:@"net.or3.show"
                          object:NSBundle.mainBundle.bundleIdentifier
                        userInfo:nil
              deliverImmediately:YES];
        close(fd);
        return false;
    }
}

void or3_open(void) {
    [NSApp activate];
    [shell.view.window makeKeyAndOrderFront:nil];
}

static BOOL secure(NSURL *url) {
    return [url.scheme.lowercaseString isEqual:@"https"] && url.host.length && !url.user && !url.password;
}
// A copy of OR3 running on this Mac.
static BOOL local(NSURL *url) {
    return [url.scheme.lowercaseString isEqual:@"http"] &&
           [@[ @"localhost", @"127.0.0.1" ] containsObject:url.host.lowercaseString ?: @""] && !url.user &&
           !url.password;
}
// The OR3 site the person chose, when it runs on this Mac. No other page on this Mac can be opened.
static BOOL ownSite(NSURL *url) {
    NSURL *site =
        [NSURL URLWithString:[NSUserDefaults.standardUserDefaults stringForKey:@"siteOrigin"] ?: @""];
    return local(url) && local(site) && [url.host.lowercaseString isEqual:site.host.lowercaseString] &&
           (url.port ?: @80).intValue == (site.port ?: @80).intValue && [url.path isEqual:@"/agents/link"];
}
static BOOL openLink(NSURL *url) {
    if (!secure(url) && !ownSite(url))
        return NO;
    if ([url.host.lowercaseString isEqual:@"openrouter.ai"] && [url.path isEqual:@"/auth"]) {
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"Choose “Use an existing API key” to connect OpenRouter on this Mac.";
        [alert addButtonWithTitle:@"OK"];
        [alert runModal];
        return NO;
    }
#ifdef OR3_CHECK
    if (ownSite(url) && [url.fragment hasPrefix:@"offer="] && url.fragment.length > 6) {
        NSLog(@"CHECK local offer");
        if ([NSProcessInfo.processInfo.environment[@"OR3_CHECK_LINK"] isEqual:@"1"])
            return [url.absoluteString writeToFile:[dataDirectory() stringByAppendingPathComponent:@"handoff"]
                                        atomically:YES encoding:NSUTF8StringEncoding error:nil];
    }
    return YES;
#else
    return [NSWorkspace.sharedWorkspace openURL:url];
#endif
}
void or3_link(const char *link) {
    NSURL *url = [NSURL URLWithString:@(link)];
    dispatch_async(dispatch_get_main_queue(), ^{
        openLink(url);
    });
}
const char *or3_save(const char *name) {
    static NSString *destination;
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = [@(name) lastPathComponent];
    if ([panel runModal] != NSModalResponseOK)
        return NULL;
    destination = panel.URL.path;
    return destination.fileSystemRepresentation;
}

@implementation Shell
- (void)show:(id)sender {
    or3_open();
}
- (void)link:(id)sender {
    or3_open();
    [_view evaluateJavaScript:@"location.hash='or3-mac=link'" completionHandler:nil];
}
- (void)toggle:(id)sender {
    if (_connector.ready)
        [_connector pause:![_snapshot[@"paused"] boolValue]];
    else
        [_connector start];
}
- (void)quit:(id)sender {
    [NSApp terminate:nil];
}
- (void)sleep:(id)sender {
    [_connector power:@"sleeping"];
}
- (void)wake:(id)sender {
    [_connector power:@"awake"];
}
- (NSMenuItem *)add:(NSString *)title action:(SEL)action {
    NSMenuItem *item = [_tray.menu addItemWithTitle:title action:action keyEquivalent:@""];
    item.target = self;
    return item;
}
- (void)menu {
    _tray = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
    _tray.menu = [NSMenu new];
    _state = [self add:@"Ready" action:nil];
    [_tray.menu addItem:NSMenuItem.separatorItem];
    [self add:@"Open OR3" action:@selector(show:)];
    [self add:@"Link your device" action:@selector(link:)];
    _pause = [self add:@"Pause" action:@selector(toggle:)];
    [_tray.menu addItem:NSMenuItem.separatorItem];
    [self add:@"Quit OR3" action:@selector(quit:)];
    [self offline];
    NSNotificationCenter *center = NSWorkspace.sharedWorkspace.notificationCenter;
    [center addObserver:self selector:@selector(sleep:) name:NSWorkspaceWillSleepNotification object:nil];
    [center addObserver:self selector:@selector(wake:) name:NSWorkspaceDidWakeNotification object:nil];
    [NSDistributedNotificationCenter.defaultCenter addObserver:self
                                                      selector:@selector(show:)
                                                          name:@"net.or3.show"
                                                        object:NSBundle.mainBundle.bundleIdentifier];
    UNUserNotificationCenter.currentNotificationCenter.delegate = self;
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
    didReceiveNotificationResponse:(UNNotificationResponse *)response
             withCompletionHandler:(void (^)(void))completion {
    dispatch_async(dispatch_get_main_queue(), ^{
        if ([response.actionIdentifier isEqual:UNNotificationDefaultActionIdentifier])
            [self openThread:response.notification.request.content.userInfo[@"threadId"]];
        completion();
    });
}
- (void)openThread:(NSString *)threadId {
    or3_open();
    if (![threadId isKindOfClass:NSString.class] || !threadId.length)
        return;
    [_view callAsyncJavaScript:@"location.hash='or3-mac=thread&threadId='+encodeURIComponent(threadId)"
                     arguments:@{@"threadId" : threadId}
                       inFrame:nil
                inContentWorld:WKContentWorld.pageWorld
             completionHandler:nil];
}
- (void)notify:(NSString *)text thread:(NSString *)threadId {
    if (_view.window.isKeyWindow && NSApp.isActive)
        return;
#ifdef OR3_CHECK
    return;
#else
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert
                          completionHandler:^(BOOL granted, NSError *error) {
                              if (!granted)
                                  return;
                              UNMutableNotificationContent *content = [UNMutableNotificationContent new];
                              content.title = @"OR3";
                              content.body = text;
                              if (threadId.length)
                                  content.userInfo = @{@"threadId" : threadId};
                              [center addNotificationRequest:[UNNotificationRequest
                                                                 requestWithIdentifier:NSUUID.UUID.UUIDString
                                                                               content:content
                                                                               trigger:nil]
                                       withCompletionHandler:nil];
                          }];
#endif
}
- (void)awake {
    BOOL working =
        [_snapshot[@"running"] count] && [NSUserDefaults.standardUserDefaults boolForKey:@"keepAwake"];
    if (working && !_activity)
        _activity = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityIdleSystemSleepDisabled
                                                                 reason:@"An agent is replying in OR3"];
    if (!working && _activity) {
        [NSProcessInfo.processInfo endActivity:_activity];
        _activity = nil;
    }
}
- (void)status:(NSDictionary *)next {
    BOOL paused = [next[@"paused"] boolValue], working = [next[@"running"] count] > 0;
    NSString *title = paused                       ? @"Paused"
                      : [next[@"questions"] count] ? @"Needs you"
                      : working                    ? @"Working"
                                                   : @"Ready";
    NSString *symbol = [title.lowercaseString stringByReplacingOccurrencesOfString:@" " withString:@"-"];
    NSImage *icon = [NSImage imageNamed:[@"menubar-" stringByAppendingString:symbol]];
    icon.size = NSMakeSize(18, 18);
    icon.template = YES;
    _tray.button.image = icon;
    _tray.button.toolTip = title;
    _state.title = title;
    _pause.title = paused ? @"Resume" : @"Pause";
    for (NSDictionary *question in next[@"questions"]) {
        if (![_snapshot[@"questions"] containsObject:question]) {
            [self notify:@"An agent needs your answer." thread:question[@"threadId"]];
            break;
        }
    }
    NSArray *current = [next[@"running"] valueForKey:@"id"];
    for (NSDictionary *turn in _snapshot[@"running"]) {
        if (![current containsObject:turn[@"id"]] &&
            NSDate.date.timeIntervalSince1970 - [turn[@"since"] doubleValue] / 1000. > 120) {
            [self notify:@"An agent finished working." thread:turn[@"threadId"]];
            break;
        }
    }
    _snapshot = next;
    [self awake];
}
- (void)offline {
    _snapshot = nil;
    [self status:@{@"paused" : @YES, @"running" : @[], @"questions" : @[]}];
}
- (BOOL)ask:(NSDictionary *)prompt {
#ifdef OR3_CHECK
    NSLog(@"CHECK dialog %@", prompt[@"kind"] ?: @"restart");
    if ([prompt[@"kind"] isEqual:@"allow_device"] &&
        [NSProcessInfo.processInfo.environment[@"OR3_CHECK_ALLOW_DEVICE"] isEqual:@"1"]) {
        NSString *path = [dataDirectory() stringByAppendingPathComponent:@"allow"];
        NSString *answer = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
        [NSFileManager.defaultManager removeItemAtPath:path error:nil];
        NSString *code = [prompt[@"message"] componentsSeparatedByString:@"\n"].firstObject;
        return answer.length == 6 && [answer isEqual:[code stringByReplacingOccurrencesOfString:@" " withString:@""]];
    }
    return [prompt[@"kind"] isEqual:@"take_over"] &&
           [prompt[@"id"] isEqual:NSProcessInfo.processInfo.environment[@"OR3_CHECK_TAKEOVER_PID"]];
#else
    or3_open();
    NSAlert *alert = [NSAlert new];
    alert.messageText = prompt[@"title"];
    alert.informativeText = prompt[@"message"];
    [alert addButtonWithTitle:prompt[@"cancel"]];
    [alert addButtonWithTitle:prompt[@"confirm"]];
    return [alert runModal] == NSAlertSecondButtonReturn;
#endif
}
- (void)stopped {
    _didStop = YES;
    or3_exit();
}
- (NSDictionary *)settings:(NSDictionary *)changes {
    if (![changes isKindOfClass:NSDictionary.class])
        return nil;
    NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
    for (NSString *key in changes) {
        id value = changes[key];
        if ([key isEqual:@"siteOrigin"]) {
            if (![value isKindOfClass:NSString.class] || [value length] > 200)
                return nil;
            NSURL *url = [NSURL URLWithString:value];
            if (!(secure(url) || local(url)) || url.path.length || url.query || url.fragment)
                return nil;
        } else if ([key isEqual:@"provider"]) {
            if (![value isEqual:@"iroh"])
                return nil;
        } else if (![@[ @"startAtLogin", @"automaticUpdates", @"keepAwake" ] containsObject:key] ||
                   CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID())
            return nil;
    }
    SMAppService *login = SMAppService.mainAppService;
    if (changes[@"startAtLogin"] &&
        [changes[@"startAtLogin"] boolValue] != (login.status == SMAppServiceStatusEnabled)) {
#ifdef OR3_CHECK
        return nil;
#else
        if ([changes[@"startAtLogin"] boolValue] ? ![login registerAndReturnError:nil]
                                                 : ![login unregisterAndReturnError:nil])
            return nil;
#endif
    }
    for (NSString *key in @[ @"keepAwake", @"automaticUpdates", @"siteOrigin" ])
        if (changes[key]) {
#ifdef OR3_CHECK
            [defaults registerDefaults:@{key : changes[key]}];
#else
            [defaults setObject:changes[key] forKey:key];
#endif
        }
    [self awake];
    NSMutableDictionary *result = [@{
        @"startAtLogin" : @(login.status == SMAppServiceStatusEnabled),
        @"keepAwake" : @([defaults boolForKey:@"keepAwake"]),
        @"provider" : @"iroh",
        @"siteOrigin" : [defaults stringForKey:@"siteOrigin"],
        @"automaticUpdates" : @([defaults boolForKey:@"automaticUpdates"]),
        @"appVersion" : NSBundle.mainBundle.infoDictionary[@"CFBundleShortVersionString"] ?: @"0.1.0"
    } mutableCopy];
#ifdef OR3_UPDATER
    result[@"updateReady"] = updateReady;
#endif
    return result;
}
- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(Answer)reply {
    WKSecurityOrigin *origin = message.frameInfo.securityOrigin;
    NSDictionary *m = message.body;
    NSString *error = @"OR3 couldn't do that.";
    if (message.webView != _view || !message.frameInfo.mainFrame || ![origin.protocol isEqual:@"tauri"] ||
        ![origin.host isEqual:@"localhost"] || origin.port || ![m isKindOfClass:NSDictionary.class] ||
        ![NSJSONSerialization isValidJSONObject:m]) {
        reply(nil, error);
        return;
    }
    NSString *cmd = m[@"cmd"];
    if ([cmd isEqual:@"request"])
        [_connector window:m reply:reply event:nil];
    else if ([cmd isEqual:@"events"]) {
        [_connector window:m
                     reply:reply
                     event:^(NSDictionary *item) {
                         [self.view callAsyncJavaScript:@"window.__or3Event(id,item)"
                                              arguments:@{@"id" : m[@"id"], @"item" : item ?: NSNull.null}
                                                inFrame:nil
                                         inContentWorld:WKContentWorld.pageWorld
                                      completionHandler:nil];
                     }];
    } else if ([cmd isEqual:@"settings"]) {
        NSDictionary *result = [self settings:m[@"change"]];
        reply(result, result ? nil : error);
    } else if ([cmd isEqual:@"openLink"]) {
        BOOL ok = [m[@"url"] isKindOfClass:NSString.class] && openLink([NSURL URLWithString:m[@"url"]]);
        reply(nil, ok ? nil : error);
    } else if ([cmd isEqual:@"notify"]) {
        // Ask for the authoritative snapshot. Notify only for a new transition,
        // including when it was the page that first learned about a question.
        [_connector refresh];
        reply(nil, nil);
    } else
        reply(nil, error);
}
@end

bool or3_quit(void) {
    if (!shell || shell.didStop)
        return true;
    if (shell.quitting)
        return false;
    if ([shell.snapshot[@"running"] count] && ![shell ask:@{
            @"title" : @"Quit while an agent is working?",
            @"message" : @"Quitting stops the connector.",
            @"confirm" : @"Quit OR3",
            @"cancel" : @"Keep working"
        }])
        return false;
    shell.quitting = YES;
    [shell.connector stop];
    return false;
}

#ifdef OR3_CHECK
#import "test.m"
#endif
// AppKit sends Cmd-Q and Dock Quit directly to the application's delegate.
// Tao 0.38 only implements applicationWillTerminate, which is too late to
// cancel. Add the optional callback without replacing Tao's delegate or methods.
static NSApplicationTerminateReply shouldQuit(id delegate, SEL action, NSApplication *application) {
    return or3_quit() ? NSTerminateNow : NSTerminateCancel;
}

void or3_reset(void) { [shell.connector resetWindow]; }
void or3_start(void *raw, const char *script) {
    id<NSApplicationDelegate> delegate = NSApp.delegate;
    SEL terminate = @selector(applicationShouldTerminate:);
    if (class_addMethod(
            object_getClass(delegate), terminate, (IMP)shouldQuit,
            protocol_getMethodDescription(@protocol(NSApplicationDelegate), terminate, NO, YES).types)) {
        NSApp.delegate = nil;
        NSApp.delegate = delegate;
    }
    shell = [Shell new];
    shell.view = (__bridge WKWebView *)raw;
    shell.connector = [Connector new];
    shell.connector.ui = shell;
    [NSUserDefaults.standardUserDefaults registerDefaults:@{
        @"keepAwake" : @YES,
#ifdef OR3_UPDATER
        @"automaticUpdates" : @YES,
#else
        @"automaticUpdates" : @NO,
#endif
        @"siteOrigin" : @"https://or3.chat"
    }];
    [shell menu];
    WKUserContentController *controller = shell.view.configuration.userContentController;
    // The first document is empty. Drop all of Wry's generic IPC and Tauri scripts
    // before navigating to the application. Only this main-frame bridge remains.
    [controller removeAllUserScripts];
    [controller removeScriptMessageHandlerForName:@"ipc"];
    [controller addScriptMessageHandlerWithReply:shell contentWorld:WKContentWorld.pageWorld name:@"or3"];
    [controller addUserScript:[[WKUserScript alloc] initWithSource:@(script)
                                                     injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                  forMainFrameOnly:YES]];
    [shell.connector start];
#ifdef OR3_CHECK
    runCheck();
#endif
    [shell.view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"tauri://localhost/"]]];
}
