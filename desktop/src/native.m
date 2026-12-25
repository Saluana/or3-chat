#import "shell.h"
#import <LocalAuthentication/LocalAuthentication.h>
#import <ServiceManagement/ServiceManagement.h>
#import <UserNotifications/UserNotifications.h>
#import <objc/runtime.h>
#import <sys/file.h>
#import <sys/stat.h>

/// One of the app's own dialogs, on screen or waiting for its turn.
@interface Dialog : NSObject
@property NSDictionary *prompt;
@property(copy) void (^then)(BOOL);
@property NSAlert *alert;
@property BOOL withdrawn;
@end
@implementation Dialog
@end

@interface Shell : NSObject <WKScriptMessageHandlerWithReply, ConnectorUI, WorkspaceUI,
                         UNUserNotificationCenterDelegate, NSMenuItemValidation>
@property WKWebView *view;
@property Connector *connector;
@property NSStatusItem *tray;
@property NSMenuItem *state, *pause, *linkItem, *macItem;
/// The server in use, and what it last said about itself.
@property NSString *origin;
@property NSDictionary *info;
@property NSString *problem;
@property NSString *workspaceScript;
@property Workspace *workspace;
@property NSMutableArray<Dialog *> *dialogs;
@property LAContext *touch;
@property NSDictionary *snapshot;
/// Questions already told about, also from before the connector restarted.
@property NSArray *announced;
@property id activity;
/// Goes up when a sign-in starts, is given up or is no longer wanted. An older one then changes nothing.
@property NSUInteger signIns;
/// macOS waits for our answer when someone logs out, restarts or shuts down.
@property BOOL quitting, didStop, loggingOut;
@end
static Shell *shell;
static NSString *const usual = @"https://or3.chat";
static NSString *directory;
#ifdef OR3_UPDATER
static NSString *updateReady;
bool or3_updates_enabled(void) {
    return [preferences() boolForKey:@"automaticUpdates"];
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
        const char *path = directory.fileSystemRepresentation;
        BOOL ours = !lstat(path, &st) && S_ISDIR(st.st_mode) && st.st_uid == geteuid();
        // Others could look but not change anything, as after copying it from another Mac. Closing it is enough.
        if (ours && (st.st_mode & 077) && !(st.st_mode & 022))
            ours = !chmod(path, 0700) && !lstat(path, &st);
        if (!ours || (st.st_mode & 077)) {
#ifndef OR3_CHECK
            [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyRegular];
            NSAlert *alert = [NSAlert new];
            alert.messageText = @"OR3 can't use its folder";
            alert.informativeText = [NSString
                stringWithFormat:@"Your agent chats are kept in %@. Other people on this Mac can change that folder, "
                                  "or it isn't yours. Make it yours alone, then open OR3 again.",
                                 directory.stringByAbbreviatingWithTildeInPath];
            [NSApp activate];
            [alert runModal];
#endif
            return false;
        }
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

// The OR3 site the person chose, when it runs on this Mac. No other page on this Mac can be opened.
static BOOL ownSite(NSURL *url) {
    return local(url) && [originOf(url) isEqual:shell.origin] && [url.path isEqual:@"/agents/link"];
}
static BOOL openLink(NSURL *url) {
    if (!secure(url) && !ownSite(url))
        return NO;
    if ([url.host.lowercaseString isEqual:@"openrouter.ai"] && [url.path isEqual:@"/auth"]) {
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"Choose “Use an existing API key” to connect OpenRouter on this Mac.";
        [alert addButtonWithTitle:@"OK"];
        [NSRunLoop.mainRunLoop performBlock:^{
            [alert runModal];
        }];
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
static NSMutableDictionary<NSString *, NSArray<NSURL *> *> *saving;
static void notSaved(NSURL *file) {
    [NSRunLoop.mainRunLoop performBlock:^{
        NSAlert *alert = [NSAlert new];
        alert.messageText = [NSString stringWithFormat:@"Couldn't save %@", file.lastPathComponent];
        alert.informativeText = @"Try downloading it again.";
        [alert runModal];
    }];
}
const char *or3_save(const char *url, const char *name) {
    static NSString *destination;
    if (saving[@(url)])
        return NULL;
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = [@(name) lastPathComponent];
    if ([panel runModal] != NSModalResponseOK)
        return NULL;
    NSArray<NSURL *> *places = placesFor(panel.URL);
    if (!places) {
        notSaved(panel.URL);
        return NULL;
    }
    saving = saving ?: [NSMutableDictionary new];
    saving[@(url)] = places;
    destination = places[0].path;
    return destination.fileSystemRepresentation;
}
void or3_saved(const char *url, bool whole) {
    NSArray<NSURL *> *places = saving[@(url)];
    [saving removeObjectForKey:@(url)];
    if (places && !putInPlace(places, whole))
        notSaved(places[1]);
}

@implementation Shell
- (void)show:(id)sender {
    if (self.inUse)
        [self showWorkspace];
    or3_open();
}
- (void)link:(id)sender {
    [self screen:@"link"];
    or3_open();
}
- (void)preferences:(id)sender {
    [self screen:@"settings"];
    or3_open();
}
- (void)thisMac:(id)sender {
    [self screen:@"agents"];
    or3_open();
}
- (void)reload:(id)sender {
    [_workspace reload];
}
- (void)workspace:(id)sender {
    [self showWorkspace];
    or3_open();
}
- (BOOL)validateMenuItem:(NSMenuItem *)item {
    if (item.action == @selector(workspace:))
        item.title = hostOf(_origin);
    BOOL workspace = _workspace && !_workspace.view.hidden;
    return item.action == @selector(reload:) ? workspace : item.action != @selector(workspace:) || self.inUse;
}
/// Settings where every Mac app has it, and the View menu: the server's OR3, the app's own screens, and loading the
/// page again.
- (void)appMenu {
    NSMenu *app = NSApp.mainMenu.itemArray.firstObject.submenu;
    if (app.numberOfItems) {
        [app insertItem:NSMenuItem.separatorItem atIndex:1];
        [app insertItemWithTitle:@"Settings…" action:@selector(preferences:) keyEquivalent:@"," atIndex:2].target = self;
    }
    NSMenu *menu = [NSApp.mainMenu itemWithTitle:@"View"].submenu;
    if (!menu)
        return;
    // Tauri turns this off, and then `validateMenuItem:` is never asked.
    menu.autoenablesItems = YES;
    [menu insertItem:NSMenuItem.separatorItem atIndex:0];
    NSArray *items = @[ @[ hostOf(_origin), @"workspace:", @"1" ], @[ @"On this Mac", @"thisMac:", @"2" ], @[ @"Reload", @"reload:", @"r" ] ];
    for (NSArray *item in items.reverseObjectEnumerator)
        [menu insertItemWithTitle:item[0] action:NSSelectorFromString(item[1]) keyEquivalent:item[2] atIndex:0].target = self;
}
- (void)toggle:(id)sender {
    if (_connector.ready)
        [_connector pause:![_snapshot[@"paused"] boolValue]];
    else {
        [_connector start];
        [self thisMac:sender];
    }
}
- (void)quit:(id)sender {
    [NSApp terminate:nil];
}
- (void)sleep:(id)sender {
    [_connector power:@"sleeping"];
}
- (void)wake:(id)sender {
    [_connector power:@"awake"];
    [self learn];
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
    _macItem = [self add:@"On this Mac" action:@selector(thisMac:)];
    _linkItem = [self add:@"Link your device" action:@selector(link:)];
    _pause = [self add:@"Pause" action:@selector(toggle:)];
    [_tray.menu addItem:NSMenuItem.separatorItem];
    [self add:@"Quit OR3" action:@selector(quit:)];
    [self offline];
    // Tauri sets the app's own menu after this.
    dispatch_async(dispatch_get_main_queue(), ^{
        [self appMenu];
    });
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
/// Without this macOS shows nothing while the app is in front.
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completion {
    completion(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}
- (void)openThread:(NSString *)threadId {
    [self showAgents];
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
    // The server's OR3 may be in front instead of the agents.
    if (_view.window.isKeyWindow && NSApp.isActive && !_view.hidden)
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
        [_snapshot[@"running"] count] && [preferences() boolForKey:@"keepAwake"];
    if (working && !_activity)
        _activity = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityIdleSystemSleepDisabled
                                                                 reason:@"An agent is replying in OR3"];
    if (!working && _activity) {
        [NSProcessInfo.processInfo endActivity:_activity];
        _activity = nil;
    }
}
- (void)show:(NSString *)title icon:(NSString *)symbol {
    NSImage *icon = [NSImage imageNamed:[@"menubar-" stringByAppendingString:symbol]];
    icon.size = NSMakeSize(18, 18);
    icon.template = YES;
    _tray.button.image = icon;
    _tray.button.toolTip = title;
    _state.title = title;
    _macItem.hidden = !self.inUse;
}
- (void)status:(NSDictionary *)next {
    BOOL paused = [next[@"paused"] boolValue], working = [next[@"running"] count] > 0;
    NSString *title = paused                       ? @"Paused"
                      : [next[@"questions"] count] ? @"Needs you"
                      : working                    ? @"Working"
                                                   : @"Ready";
    [self show:title icon:[title.lowercaseString stringByReplacingOccurrencesOfString:@" " withString:@"-"]];
    _pause.title = paused ? @"Resume" : @"Pause";
    _linkItem.hidden = ![next[@"linking"] boolValue];
    for (NSDictionary *question in next[@"questions"]) {
        if (![_announced containsObject:question]) {
            [self notify:@"An agent needs your answer." thread:question[@"threadId"]];
            break;
        }
    }
    _announced = next[@"questions"];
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
- (void)online {
    [_workspace online];
}
- (void)offline {
    _snapshot = nil;
    [self show:@"Not running" icon:@"paused"];
    _pause.title = @"Start";
    _linkItem.hidden = YES;
    [self awake];
}
// The connector wrote every word. A page can start a question, never answer it.
- (void)ask:(NSDictionary *)prompt then:(void (^)(BOOL))then {
    NSString *origin = prompt[@"origin"], *kind = prompt[@"kind"];
    // Only for the page the person is looking at. Anything else would be a surprise.
    if (origin && !([_workspace.origin isEqual:origin] && _workspace.inFront)) {
        then(NO);
        return;
    }
#ifdef OR3_CHECK
    NSLog(@"CHECK dialog %@", kind ?: @"restart");
    if ([kind isEqual:@"allow_device"] &&
        [NSProcessInfo.processInfo.environment[@"OR3_CHECK_ALLOW_DEVICE"] isEqual:@"1"]) {
        NSString *path = [dataDirectory() stringByAppendingPathComponent:@"allow"];
        NSString *answer = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
        [NSFileManager.defaultManager removeItemAtPath:path error:nil];
        NSString *code = [prompt[@"message"] componentsSeparatedByString:@"\n"].firstObject;
        then(answer.length == 6 && [answer isEqual:[code stringByReplacingOccurrencesOfString:@" " withString:@""]]);
    } else if (origin) {
        [prompt[@"message"] writeToFile:[dataDirectory() stringByAppendingPathComponent:kind]
                             atomically:YES
                               encoding:NSUTF8StringEncoding
                                  error:nil];
        then([NSProcessInfo.processInfo.environment[@"OR3_CHECK_SITE"] isEqual:@"1"]);
    } else if ([@[ @"switch", @"forget" ] containsObject:kind ?: @""])
        then([NSProcessInfo.processInfo.environment[@"OR3_CHECK_SITE"] isEqual:@"1"]);
    else
        then([kind isEqual:@"take_over"] &&
             [prompt[@"id"] isEqual:NSProcessInfo.processInfo.environment[@"OR3_CHECK_TAKEOVER_PID"]]);
#else
    if ([kind isEqual:@"unlock"])
        [self touch:prompt[@"message"]
              plain:^{
                  [self dialog:prompt then:then];
              }
               then:then];
    else if ([kind isEqual:@"approve"])
        [self dialog:prompt
                then:^(BOOL yes) {
                    if (yes)
                        [self touch:@"approve this action"
                              plain:^{
                                  then(YES);
                              }
                               then:then];
                    else
                        then(NO);
                }];
    else
        [self dialog:prompt then:then];
#endif
}
- (void)dialog:(NSDictionary *)prompt then:(void (^)(BOOL))then {
    Dialog *question = [Dialog new];
    question.prompt = prompt;
    question.then = then;
    _dialogs = _dialogs ?: [NSMutableArray new];
    [_dialogs addObject:question];
    if (_dialogs.count == 1)
        [self nextDialog];
}
/// A dialog opened from the main queue would hold up everything else on it: the agents, the pages and its own
/// withdrawal. The run loop's common modes also show it while macOS waits to log out.
- (void)nextDialog {
    [NSRunLoop.mainRunLoop performInModes:@[ NSRunLoopCommonModes ]
                                    block:^{
                                        Dialog *question = self.dialogs.firstObject;
                                        if (!question || question.alert)
                                            return;
                                        or3_open();
                                        question.alert = [self alertFor:question.prompt];
                                        BOOL yes = [question.alert runModal] == NSAlertSecondButtonReturn;
                                        [self.dialogs removeObject:question];
                                        if (self.dialogs.count)
                                            [self nextDialog];
                                        question.then(yes && !question.withdrawn);
                                    }];
}
- (NSAlert *)alertFor:(NSDictionary *)prompt {
    NSAlert *alert = [NSAlert new];
    NSString *message = prompt[@"message"];
    alert.messageText = prompt[@"title"];
    if ([prompt[@"kind"] isEqual:@"approve"]) {
        // The whole action, however long. macOS would otherwise make a dialog taller than the screen.
        NSScrollView *scroll = [NSTextView scrollableTextView];
        NSTextView *text = scroll.documentView;
        text.editable = NO;
        text.string = message;
        text.font = [NSFont monospacedSystemFontOfSize:NSFont.smallSystemFontSize weight:NSFontWeightRegular];
        text.textContainerInset = NSMakeSize(4, 6);
        scroll.frame = NSMakeRect(0, 0, 420, 40);
        [text.layoutManager ensureLayoutForTextContainer:text.textContainer];
        CGFloat height = [text.layoutManager usedRectForTextContainer:text.textContainer].size.height + 16;
        scroll.frame = NSMakeRect(0, 0, 420, MIN(MAX(height, 40), 320));
        scroll.borderType = NSBezelBorder;
        alert.accessoryView = scroll;
    } else
        alert.informativeText = message;
    // The first button is the one Return presses.
    [alert addButtonWithTitle:prompt[@"cancel"]];
    [alert addButtonWithTitle:prompt[@"confirm"]];
    return alert;
}
/// Touch ID, a watch or the Mac's password. `plain` runs on a Mac that has none of them.
- (void)touch:(NSString *)reason plain:(dispatch_block_t)plain then:(void (^)(BOOL))then {
    LAContext *context = [LAContext new];
    NSError *error;
    if (_touch) {
        then(NO);
        return;
    }
    if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&error]) {
        if (error.code == LAErrorPasscodeNotSet)
            plain();
        else
            then(NO);
        return;
    }
    _touch = context;
    [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
            localizedReason:reason
                      reply:^(BOOL yes, NSError *error) {
                          dispatch_async(dispatch_get_main_queue(), ^{
                              self.touch = nil;
                              then(yes);
                          });
                      }];
}
- (void)withdraw:(NSString *)identifier {
    [_touch invalidate];
    for (Dialog *question in _dialogs.copy) {
        if (![question.prompt[@"id"] isEqual:identifier])
            continue;
        question.withdrawn = YES;
        if (!question.alert) {
            [_dialogs removeObject:question];
            question.then(NO);
        } else if (NSApp.modalWindow == question.alert.window)
            [NSApp abortModal];
    }
}

// The window
/// The size and place it had last time, also on another screen.
- (void)restoreWindow {
    NSWindow *window = _view.window;
    NSString *frame = [preferences() stringForKey:@"windowFrame"];
    if (frame)
        [window setFrameFromString:frame];
    NSData *colour = [preferences() dataForKey:@"windowColour"];
    [self paint:colour ? [NSKeyedUnarchiver unarchivedObjectOfClass:NSColor.class fromData:colour error:nil] : nil];
    for (NSNotificationName name in @[ NSWindowDidMoveNotification, NSWindowDidResizeNotification ])
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(placed:) name:name object:window];
    // A page in WebKit's own white changes nothing, so look again once it has loaded.
    for (NSString *path in @[ @"underPageBackgroundColor", @"loading" ])
        [_view addObserver:self forKeyPath:path options:0 context:nil];
    [NSApp addObserver:self forKeyPath:@"effectiveAppearance" options:NSKeyValueObservingOptionInitial context:nil];
}
- (void)placed:(NSNotification *)note {
    NSWindow *window = _view.window;
    if (!(window.styleMask & NSWindowStyleMaskFullScreen))
        [preferences() setObject:window.stringWithSavedFrame forKey:@"windowFrame"];
}
- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    // The window's own look follows the page. The pages keep following macOS, or "System" would follow itself.
    if (object == NSApp)
        _view.superview.appearance = NSApp.effectiveAppearance;
    else if (!_view.loading)
        [self workspacePainted];
}
- (void)workspacePainted {
    [self paint:_view.hidden ? _workspace.colour : _view.underPageBackgroundColor];
}
/// The title bar in the page's own colour, with text and buttons that stay readable on it.
- (void)paint:(NSColor *)colour {
    colour = [colour colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
    if (colour.alphaComponent < 1)
        return;
    NSWindow *window = _view.window;
    BOOL light = .299 * colour.redComponent + .587 * colour.greenComponent + .114 * colour.blueComponent > .5;
    window.appearance = [NSAppearance appearanceNamed:light ? NSAppearanceNameAqua : NSAppearanceNameDarkAqua];
    window.backgroundColor = colour;
    [preferences() setObject:[NSKeyedArchiver archivedDataWithRootObject:colour requiringSecureCoding:YES error:nil]
                      forKey:@"windowColour"];
}

// The two views in the one window
- (BOOL)inUse {
    return [[preferences() stringForKey:@"workspace"] isEqual:_origin];
}
- (void)showWorkspace {
    if (!_workspace) {
        _workspace = [[Workspace alloc] initWithOrigin:_origin
                                                script:_workspaceScript
                                             connector:_connector
                                                agents:[preferences() boolForKey:@"workspaceAgents"]
                                                signIn:[[preferences() stringForKey:@"signsIn"] isEqual:_origin]];
        _workspace.ui = self;
        _workspace.view.frame = _view.frame;
        _workspace.view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [_view.superview addSubview:_workspace.view];
        [_workspace load:@"/"];
    }
    _problem = nil;
    _view.hidden = YES;
    _workspace.view.hidden = NO;
    [_view.window makeFirstResponder:_workspace.view.subviews.firstObject];
    // Everyone else's address stays in sight. Our own needs no reminder.
    _view.window.title = [_origin isEqual:usual] ? @"OR3" : [@"OR3 · " stringByAppendingString:hostOf(_origin)];
    [self workspacePainted];
}
- (void)showAgents {
    _view.hidden = NO;
    _workspace.view.hidden = YES;
    [_view.window makeFirstResponder:_view];
    _view.window.title = @"OR3";
    [self workspacePainted];
}
- (void)screen:(NSString *)name {
    [self showAgents];
    [_view callAsyncJavaScript:@"location.hash='or3-mac='+name"
                     arguments:@{@"name" : name}
                       inFrame:nil
                inContentWorld:WKContentWorld.pageWorld
             completionHandler:nil];
}
- (void)workspaceShowAgents {
    [self screen:@"agents"];
}
- (void)workspaceFailed:(NSString *)problem {
    if (!_workspace)
        return;
    _problem = problem;
    [_workspace close];
    _workspace = nil;
    [self screen:@"offline"];
}
- (void)workspaceSignIn {
    [self signIn:_origin
           reply:^(NSDictionary *status, NSString *error) {
               if (!status[@"problem"] || [status[@"problem"] isEqual:@"cancelled"])
                   return;
               self.problem = status[@"problem"];
               [self screen:@"offline"];
           }];
}

// The server
/// What the app's screens may know. Nothing here came from anywhere but the shell and the server's own answer.
- (NSDictionary *)about:(NSDictionary *)info {
    NSMutableDictionary *status = [@{
        @"origin" : info[@"origin"] ?: _origin,
        @"inUse" : @(self.inUse),
        @"old" : info[@"old"] ?: @NO
    } mutableCopy];
    for (NSString *key in @[ @"name", @"problem", @"movedTo" ])
        status[key] = info[key];
    return status;
}
/// Asks the server in use where its relay is. When it can't say, the last answer still stands.
- (void)learn {
    NSString *origin = _origin;
    checkServer(origin, ^(NSDictionary *info) {
        if (!info[@"problem"] && [origin isEqual:self.origin])
            [self keep:info];
    });
}
- (void)keep:(NSDictionary *)info {
    _info = info;
    NSString *relay = info[@"relayUrl"];
    [preferences() setObject:relay forKey:@"relay"];
    [preferences() setObject:info[@"origin"] forKey:@"relayFrom"];
    [preferences() setObject:[info[@"appSignIn"] boolValue] ? info[@"origin"] : nil forKey:@"signsIn"];
    [_connector relay:relay of:info[@"origin"]];
}
- (void)use:(NSDictionary *)info {
    if (![info[@"origin"] isEqual:_origin] || !self.inUse) {
        [_workspace close];
        _workspace = nil;
    }
    _origin = info[@"origin"];
    [preferences() setObject:_origin forKey:@"siteOrigin"];
    [preferences() setObject:_origin forKey:@"workspace"];
    _macItem.hidden = NO;
    [self keep:info];
    [self showWorkspace];
}
/// Devices linked through the old server can't find this Mac through the new one.
- (void)leaving:(NSString *)next then:(void (^)(BOOL))then {
    if ([next isEqual:_origin]) {
        then(YES);
        return;
    }
    [_connector devices:^(NSArray *devices) {
        NSUInteger others = 0;
        for (NSDictionary *device in devices)
            others += [device isKindOfClass:NSDictionary.class] && ![device[@"thisMac"] isEqual:@YES];
        if (!others) {
            then(YES);
            return;
        }
        [self ask:@{
            @"kind" : @"switch",
            @"title" : [NSString stringWithFormat:@"Switch to %@?", hostOf(next)],
            @"message" : [NSString stringWithFormat:@"Devices you linked through %@ can't reach this Mac until you "
                                                     "switch back or link them again.",
                                                    hostOf(self.origin)],
            @"confirm" : @"Switch",
            @"cancel" : @"Cancel"
        }
             then:then];
    }];
}
- (void)signIn:(NSString *)origin reply:(Answer)reply {
    void (^no)(NSString *) = ^(NSString *problem) {
        reply([self about:@{@"origin" : origin, @"problem" : problem}], nil);
    };
    NSUInteger mine = ++_signIns;
    checkServer(origin, ^(NSDictionary *info) {
        if (mine != self.signIns) {
            no(@"cancelled");
            return;
        }
        if (info[@"problem"]) {
            reply([self about:info], nil);
            return;
        }
        [self leaving:origin
                 then:^(BOOL yes) {
                     if (!yes || mine != self.signIns) {
                         no(@"cancelled");
                         return;
                     }
                     // No accounts, or a server from before the Mac app: its own pages do the rest.
                     if (![info[@"accounts"] boolValue] || ![info[@"appSignIn"] boolValue]) {
                         [self use:info];
                         reply([self about:info], nil);
                         return;
                     }
                     signInWithBrowser(origin, self.view.window, ^(NSDictionary *handed, NSString *problem) {
                         if (mine != self.signIns) {
                             no(@"cancelled");
                             return;
                         }
                         or3_open();
                         if (!handed) {
                             no(problem);
                             return;
                         }
                         [self use:info];
                         [self.workspace finishSignIn:handed];
                         reply([self about:info], nil);
                     });
                 }];
    });
}
- (void)forget:(Answer)reply {
    NSString *host = hostOf(_origin);
    [self ask:@{
        @"kind" : @"forget",
        @"title" : [NSString stringWithFormat:@"Remove %@ from this app?", host],
        @"message" : @"You'll be signed out here. Changes that haven't synced yet are lost. Nothing is deleted from "
                      "the server.",
        @"confirm" : @"Remove",
        @"cancel" : @"Cancel"
    }
         then:^(BOOL yes) {
             if (!yes) {
                 reply([self about:self.info], nil);
                 return;
             }
             self.signIns++;
             cancelSignIn();
             if (!self.workspace)
                 [self showWorkspace];
             Workspace *workspace = self.workspace;
             self.workspace = nil;
             [preferences() removeObjectForKey:@"workspace"];
             [preferences() removeObjectForKey:@"siteOrigin"];
             self.origin = usual;
             self.info = nil;
             self.problem = nil;
             self.macItem.hidden = YES;
             [self showAgents];
             [self.connector relay:nil of:usual];
             [self learn];
             [workspace forget:^{
                 reply([self about:nil], nil);
             }];
         }];
}
- (void)server:(NSDictionary *)m reply:(Answer)reply {
    NSString *action = m[@"action"];
    NSDictionary *typed = [m[@"address"] isKindOfClass:NSString.class] ? cleanAddress(m[@"address"]) : nil;
    if ([action isEqual:@"status"]) {
        NSMutableDictionary *status = [[self about:_info] mutableCopy];
        status[@"problem"] = _problem;
        reply(status, nil);
    } else if ([action isEqual:@"check"] || [action isEqual:@"signIn"]) {
        NSString *origin = m[@"address"] ? typed[@"origin"] : _origin;
        if (!origin)
            reply([self about:@{@"origin" : @"", @"problem" : typed[@"problem"] ?: @"address"}], nil);
        else if ([action isEqual:@"signIn"])
            [self signIn:origin reply:reply];
        else
            checkServer(origin, ^(NSDictionary *info) {
                reply([self about:info], nil);
            });
    } else if ([action isEqual:@"cancel"]) {
        _signIns++;
        cancelSignIn();
        reply([self about:_info], nil);
    } else if ([action isEqual:@"open"] && self.inUse) {
        [self showWorkspace];
        reply([self about:_info], nil);
    } else if ([action isEqual:@"forget"] && self.inUse)
        [self forget:reply];
    else
        reply(nil, @"OR3 couldn't do that.");
}
/// The offer in a link page's address, when that page is on the server in use.
- (NSString *)offerIn:(NSURL *)url {
    if (![originOf(url) isEqual:_origin] || ![url.path isEqual:@"/agents/link"] ||
        ![url.fragment hasPrefix:@"offer="])
        return nil;
    NSString *text = [url.fragment substringFromIndex:6];
    text = [[text stringByReplacingOccurrencesOfString:@"-" withString:@"+"] stringByReplacingOccurrencesOfString:@"_"
                                                                                                       withString:@"/"];
    text = [text stringByPaddingToLength:(text.length + 3) / 4 * 4 withString:@"=" startingAtIndex:0];
    NSData *data = [[NSData alloc] initWithBase64EncodedString:text options:0];
    return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
}
- (void)stopped {
    _didStop = YES;
    if (_loggingOut)
        [self mayLogOut:YES];
    else
        or3_exit();
}
- (void)mayLogOut:(BOOL)yes {
    _loggingOut = NO;
    // Never before `shouldQuit` has said to wait for this.
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp replyToApplicationShouldTerminate:yes];
    });
}
- (NSDictionary *)settings:(NSDictionary *)changes {
    if (![changes isKindOfClass:NSDictionary.class])
        return nil;
    NSUserDefaults *defaults = preferences();
    for (NSString *key in changes) {
        id value = changes[key];
        if ([key isEqual:@"provider"]) {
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
    for (NSString *key in @[ @"keepAwake", @"automaticUpdates" ])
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
        @"siteOrigin" : _origin,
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
        NSURL *url = [m[@"url"] isKindOfClass:NSString.class] ? [NSURL URLWithString:m[@"url"]] : nil;
        void (^browser)(void) = ^{
            reply(nil, openLink(url) ? nil : error);
        };
        NSString *offer = [self offerIn:url];
        if (offer && _workspace)
            [_workspace offer:offer
                         then:^(BOOL sent) {
                             if (sent)
                                 reply(@"sent", nil);
                             else
                                 browser();
                         }];
        else
            browser();
    } else if ([cmd isEqual:@"server"]) {
        [self server:m reply:reply];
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
    shell.quitting = YES;
    if ([shell.snapshot[@"running"] count])
        [shell ask:@{
            @"title" : @"Quit while an agent is working?",
            @"message" : @"Quitting stops the connector.",
            @"confirm" : @"Quit OR3",
            @"cancel" : @"Keep working"
        }
            then:^(BOOL yes) {
                if (yes) {
                    [shell.connector stop];
                    return;
                }
                shell.quitting = NO;
                if (shell.loggingOut)
                    [shell mayLogOut:NO];
            }];
    else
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
    NSAppleEventDescriptor *event = NSAppleEventManager.sharedAppleEventManager.currentAppleEvent;
    // Logging out, restarting or shutting down. "Cancel" would stop that for every app, so macOS waits instead.
    BOOL loggingOut = event.eventID == kAEQuitApplication && [event attributeDescriptorForKeyword:kAEQuitReason];
    if (loggingOut && !shell.didStop)
        shell.loggingOut = YES;
#ifdef OR3_CHECK
    NSLog(@"CHECK quit %@", loggingOut ? @"to log out" : @"");
#endif
    return or3_quit() ? NSTerminateNow : loggingOut ? NSTerminateLater : NSTerminateCancel;
}

void or3_reset(void) { [shell.connector resetWindow]; }
void or3_start(void *raw, const char *script, const char *workspace) {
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
    [preferences() registerDefaults:@{
        @"keepAwake" : @YES,
#ifdef OR3_UPDATER
        @"automaticUpdates" : @YES,
#else
        @"automaticUpdates" : @NO,
#endif
        @"siteOrigin" : usual,
        @"workspaceAgents" : @NO
    }];
    shell.workspaceScript = @(workspace);
    NSString *saved = [preferences() stringForKey:@"siteOrigin"];
    shell.origin = originOf([NSURL URLWithString:saved ?: @""]) ?: usual;
    [shell restoreWindow];
    // Started by macOS at login: only the menu bar, until someone opens it.
    NSAppleEventDescriptor *launch = NSAppleEventManager.sharedAppleEventManager.currentAppleEvent;
    if ([launch paramDescriptorForKeyword:keyAEPropData].enumCodeValue != keyAELaunchedAsLogInItem)
        [shell.view.window makeKeyAndOrderFront:nil];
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
    if ([[preferences() stringForKey:@"relayFrom"] isEqual:shell.origin])
        [shell.connector relay:[preferences() stringForKey:@"relay"] of:shell.origin];
    [shell.connector start];
    [shell learn];
    // Someone may change the relay in Admin while this Mac stays on for weeks.
    [NSTimer scheduledTimerWithTimeInterval:30 * 60
                                    repeats:YES
                                      block:^(NSTimer *timer) {
                                          [shell learn];
                                      }]
        .tolerance = 5 * 60;
    if (shell.inUse)
        [shell showWorkspace];
#ifdef OR3_CHECK
    runCheck();
#endif
    [shell.view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"tauri://localhost/"]]];
}
