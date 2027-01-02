#import "shell.h"
#import "finder.h"
#import <Carbon/Carbon.h>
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

/// Between the server's page and the app's own screens while those are a panel over it. A click on it closes them.
static const CGFloat dimmed = .4;
@interface Backdrop : NSView
@property NSRect panelFrame;
@property(copy) dispatch_block_t clicked, resized;
@end
@implementation Backdrop
- (void)drawRect:(NSRect)dirty {
    [[NSColor.blackColor colorWithAlphaComponent:dimmed] setFill];
    NSRectFillUsingOperation(self.bounds, NSCompositingOperationCopy);
    [NSGraphicsContext saveGraphicsState];
    NSShadow *shadow = [NSShadow new];
    shadow.shadowOffset = NSMakeSize(0, -8);
    shadow.shadowBlurRadius = 22;
    shadow.shadowColor = [NSColor.blackColor colorWithAlphaComponent:.45];
    [shadow set];
    [NSColor.blackColor setFill];
    [[NSBezierPath bezierPathWithRoundedRect:_panelFrame xRadius:12 yRadius:12] fill];
    [NSGraphicsContext restoreGraphicsState];
}
- (void)mouseDown:(NSEvent *)event { _clicked(); }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return NO; }
- (void)resetCursorRects { [self addCursorRect:self.bounds cursor:NSCursor.arrowCursor]; }
- (void)setFrameSize:(NSSize)size {
    [super setFrameSize:size];
    if (_resized)
        _resized();
}
@end

@interface Shell : NSObject <WKScriptMessageHandlerWithReply, ConnectorUI, WorkspaceUI,
                         UNUserNotificationCenterDelegate, NSMenuItemValidation, NSMenuDelegate>
@property WKWebView *view;
@property Connector *connector;
@property NSStatusItem *tray;
@property NSMenuItem *state, *pause, *linkItem;
@property EventHotKeyRef quickKey;
@property EventHandlerRef quickHandler;
- (void)quickChat:(id)sender;
/// The server in use, and what it last said about itself.
@property NSString *origin;
@property NSDictionary *info;
@property NSString *problem;
@property NSString *workspaceScript;
@property Workspace *workspace;
@property LocalServer *localServer;
@property NSUInteger localVisit;
@property BOOL managingLocal, localStopped;
@property NSMutableArray<Dialog *> *dialogs;
@property LAContext *touch;
@property NSDictionary *snapshot;
/// Questions already told about, also from before the connector restarted.
@property NSArray *announced;
@property id activity;
/// Goes up when a sign-in starts, is given up or is no longer wanted. An older one then changes nothing.
@property NSUInteger signIns;
/// The last of those that the app's own screens asked for, and the last that opened the browser.
@property NSUInteger screenSignIn, browserSignIn;
/// What those screens still wait for from a server. Each block answers "cancelled".
@property NSMutableDictionary<NSUUID *, dispatch_block_t> *waiting;
@property Backdrop *backdrop;
/// macOS waits for our answer when someone logs out, restarts or shuts down.
@property BOOL quitting, didStop, loggingOut;
@end
static Shell *shell;
bool or3_quit(void);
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
            alert.messageText = @"OR3 can’t use its folder";
            alert.informativeText = [NSString
                stringWithFormat:@"Your agent chats are kept in %@. Other people on this Mac can change that folder, "
                                  "or it isn’t yours. Make it yours alone, then open OR3 again.",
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

#ifdef OR3_CHECK
/// Beside every screen, so a check can run while someone uses this Mac.
static BOOL offScreen(void) {
    if (![NSProcessInfo.processInfo.environment[@"OR3_CHECK_OFF_SCREEN"] isEqual:@"1"])
        return NO;
    NSApp.activationPolicy = NSApplicationActivationPolicyAccessory;
    [shell.view.window setFrameOrigin:NSMakePoint(-20000, -20000)];
    [shell.view.window orderFrontRegardless];
    return YES;
}
#endif
void or3_open(void) {
#ifdef OR3_CHECK
    if (offScreen())
        return;
#endif
    [NSApp activate];
    if (shell.view.window.miniaturized)
        [shell.view.window deminiaturize:nil];
    [shell.view.window makeKeyAndOrderFront:nil];
}

// The OR3 site the person chose, when it runs on this Mac. No other page on this Mac can be opened.
static BOOL ownSite(NSURL *url) {
    return local(url) && [originOf(url) isEqual:shell.origin] && [url.path isEqual:@"/agents/link"];
}
static BOOL openLink(NSURL *url) {
    if (!secure(url) && !ownSite(url))
        return NO;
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
        alert.messageText = [NSString stringWithFormat:@"Couldn’t save %@", file.lastPathComponent];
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
    else if (places && whole)
        agentSaved(places[1]);
}

// A registered shortcut gets only its own key, with no system-wide event monitor.
static OSStatus quickPress(EventHandlerCallRef next, EventRef event, void *context) {
    EventHotKeyID key = {};
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL, sizeof(key), NULL, &key) ||
        key.signature != 'OR3Q' || key.id != 1 || !shell.quickKey)
        return eventNotHandledErr;
    [shell quickChat:nil];
    return noErr;
}

static NSString *quickChatKey(void) {
    // Don't take over a different system-wide shortcut on upgrade.
    return [preferences() stringForKey:@"quickChatKey"] ?:
        ([preferences() boolForKey:@"quickChat"] ? @"command-option-shift-a" : @"option-space");
}

@implementation Shell
- (BOOL)setShortcut:(NSString *)shortcut {
    if (!shortcut) {
        if (_quickKey && UnregisterEventHotKey(_quickKey) != noErr)
            return NO;
        _quickKey = NULL;
        return YES;
    }
    if (_quickKey && [shortcut isEqual:quickChatKey()])
        return YES;
    if (!_quickHandler) {
        EventTypeSpec type = {kEventClassKeyboard, kEventHotKeyPressed};
        if (InstallApplicationEventHandler(quickPress, 1, &type, NULL, &_quickHandler) != noErr)
            return NO;
    }
    EventHotKeyID key = {'OR3Q', 1};
    BOOL legacy = [shortcut isEqual:@"command-option-shift-a"];
    UInt32 modifiers = legacy ? cmdKey | optionKey | shiftKey :
        [shortcut isEqual:@"control-shift-space"] ? controlKey | shiftKey : optionKey;
    // Keep the previous key working if the new combination is already reserved.
    EventHotKeyRef next = NULL;
    if (RegisterEventHotKey(legacy ? kVK_ANSI_A : kVK_Space, modifiers, key, GetApplicationEventTarget(),
                            kEventHotKeyExclusive, &next) != noErr)
        return NO;
    if (_quickKey && UnregisterEventHotKey(_quickKey) != noErr) {
        UnregisterEventHotKey(next);
        return NO;
    }
    _quickKey = next;
    return YES;
}
- (void)quickChat:(id)sender {
    if (_quitting || NSApp.modalWindow || _view.window.attachedSheet)
        return;
    [self screen:@"agents&quick"];
    or3_open();
}
- (void)activityChat:(NSMenuItem *)sender {
    [self openThread:sender.representedObject];
}
- (void)menuNeedsUpdate:(NSMenu *)menu {
    if (menu != _tray.menu)
        return;
    // Rebuild on open so the active menu never jumps beneath the mouse.
    while (menu.numberOfItems && [menu itemAtIndex:0].tag == 41)
        [menu removeItemAtIndex:0];
    NSMutableSet *shown = [NSMutableSet new];
    NSInteger index = 0;
    for (NSString *key in @[ @"questions", @"running" ]) {
        BOOL questions = [key isEqual:@"questions"];
        BOOL heading = NO;
        for (NSDictionary *row in _snapshot[key]) {
            NSString *thread = row[@"threadId"];
            if (!thread.length || [shown containsObject:thread])
                continue;
            [shown addObject:thread];
            if (!heading) {
                NSMenuItem *header = [NSMenuItem sectionHeaderWithTitle:questions ? @"Needs you" : @"Working"];
                header.tag = 41;
                [menu insertItem:header atIndex:index++];
                heading = YES;
            }
            NSString *agent = [row[@"agent"] length] ? row[@"agent"] : @"Agent";
            NSString *title = [row[@"title"] length] ? row[@"title"] : @"New chat";
            if (title.length > 40)
                title = [[title substringWithRange:[title rangeOfComposedCharacterSequencesForRange:NSMakeRange(0, 39)]]
                             stringByAppendingString:@"…"];
            NSString *info;
            if (questions)
                info = [row[@"kind"] isEqual:@"approval"] ? @"Approval" : @"Question";
            else {
                NSInteger seconds = MAX(0, NSDate.date.timeIntervalSince1970 - [row[@"since"] doubleValue] / 1000.);
                info = seconds < 60 ? [NSString stringWithFormat:@"%lds", (long)seconds]
                                    : [NSString stringWithFormat:@"%ldm %02lds", (long)(seconds / 60), (long)(seconds % 60)];
            }
            NSString *label = [NSString stringWithFormat:@"%@ · %@  —  %@", agent, title, info];
            NSMenuItem *item = [menu insertItemWithTitle:label action:@selector(activityChat:) keyEquivalent:@"" atIndex:index++];
            item.target = self;
            item.tag = 41;
            item.representedObject = thread;
        }
    }
    _state.hidden = index && ![_snapshot[@"paused"] boolValue];
}
- (void)show:(id)sender {
    if (self.inUse)
        [self backToWorkspace];
    or3_open();
}
- (void)link:(id)sender {
    [self screen:[@"link&request=" stringByAppendingString:NSUUID.UUID.UUIDString]];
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
- (void)switchServer:(id)sender {
    [self screen:@"server"];
    or3_open();
}
- (void)reload:(id)sender {
    [_workspace reload];
}
- (void)workspace:(id)sender {
    [self backToWorkspace];
    or3_open();
}
- (BOOL)validateMenuItem:(NSMenuItem *)item {
    if (item.action == @selector(workspace:))
        item.title = hostOf(_origin);
    BOOL workspace = _workspace && _view.hidden;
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
    NSArray *items = @[ @[ hostOf(_origin), @"workspace:", @"1" ], @[ @"Agents on this Mac", @"thisMac:", @"2" ],
                        @[ @"Switch Server…", @"switchServer:", @"3" ], @[ @"Reload", @"reload:", @"r" ] ];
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
    [_localServer remote:@"sleep" device:nil then:nil];
}
- (void)wake:(id)sender {
    [_connector power:@"awake"];
    [_localServer remote:@"wake" device:nil then:nil];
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
    _tray.menu.delegate = self;
#ifndef OR3_CHECK
    if ([preferences() boolForKey:@"quickChat"])
        [self setShortcut:quickChatKey()];
#endif
    _state = [self add:@"Ready" action:nil];
    [_tray.menu addItem:NSMenuItem.separatorItem];
    [self add:@"New agent chat" action:@selector(quickChat:)];
    [self add:@"Open OR3" action:@selector(show:)];
    [self add:@"Agents on this Mac" action:@selector(thisMac:)];
    [_tray.menu addItem:agentDownloadsMenu()];
    _linkItem = [self add:@"Link your device" action:@selector(link:)];
    _pause = [self add:@"Pause" action:@selector(toggle:)];
    [_tray.menu addItem:NSMenuItem.separatorItem];
    [self add:@"Settings…" action:@selector(preferences:)];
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
    or3_open();
    if (![threadId isKindOfClass:NSString.class] || !threadId.length) {
        [self show:nil];
        return;
    }
    // A notification belongs in the same workspace as an Open chat click.
    if (!self.inUse) {
        [self openHere:threadId];
        return;
    }
    [self thread:threadId then:^(BOOL handled) {
        if (handled || !self.inUse)
            return;
#ifdef OR3_CHECK
        NSLog(@"CHECK chat unavailable");
#else
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"Chat not opened";
        alert.informativeText = self.workspace.loaded ? @"Agent chats aren’t enabled in this workspace."
            : @"When your workspace is ready, choose the conversation in Agents.";
        [alert beginSheetModalForWindow:self.view.window completionHandler:nil];
#endif
    }];
}
/// In the server's own page, when it uses the agents. It says whether it could.
- (void)thread:(NSString *)threadId then:(void (^)(BOOL))then {
    if (!self.inUse || !self.workspaceAgents || _managingLocal) {
        then(NO);
        return;
    }
    // Bring the existing page forward before it asks for consent. The panel
    // must not cover either the page's feedback or the document underneath.
    [self backToWorkspace];
    if (_workspace)
        [_workspace openThread:threadId then:then];
    else
        then(NO);
}
- (void)openHere:(NSString *)threadId {
    [_view callAsyncJavaScript:@"location.hash='or3-mac=thread&threadId='+encodeURIComponent(threadId)"
                     arguments:@{@"threadId" : threadId}
                       inFrame:nil
                inContentWorld:WKContentWorld.pageWorld
             completionHandler:^(id value, NSError *error) {
                   [self showAgents];
               }];
}
- (void)notify:(NSString *)text forItem:(NSDictionary *)item {
#ifndef OR3_CHECK
    if ([item[@"muted"] boolValue] || ![preferences() boolForKey:@"agentNotifications"])
        return;
    NSString *threadId = item[@"threadId"];
    NSString *title = @"OR3";
    if ([preferences() boolForKey:@"notificationDetails"] && [item[@"agent"] length])
        title = [item[@"title"] length] ? [NSString stringWithFormat:@"%@ · %@", item[@"agent"], item[@"title"]]
                                        : item[@"agent"];
    void (^post)(void) = ^{
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        if (![preferences() boolForKey:@"agentNotifications"])
            return;
        UNMutableNotificationContent *content = [UNMutableNotificationContent new];
        content.title = title;
        content.body = text;
        if (threadId.length)
            content.userInfo = @{@"threadId" : threadId};
        [center addNotificationRequest:[UNNotificationRequest requestWithIdentifier:item[@"id"]
                                                                            content:content
                                                                            trigger:nil]
                 withCompletionHandler:nil];
    };
    // Read only IDs shown in the active document. Never pass a local ID to a server page.
    WKWebView *page = _view.hidden ? (WKWebView *)_workspace.view.subviews.firstObject : _view;
    if (!threadId.length || !_view.window.isKeyWindow || !NSApp.isActive || ![page isKindOfClass:WKWebView.class]) {
        post();
        return;
    }
    [page evaluateJavaScript:@"Array.from(document.querySelectorAll('[data-or3-agent-thread]'))"
                              ".filter(el=>el.getClientRects().length).map(el=>el.dataset.or3AgentThread)"
                     inFrame:nil
              inContentWorld:WKContentWorld.defaultClientWorld
           completionHandler:^(id ids, NSError *error) {
               if (![ids isKindOfClass:NSArray.class] || ![ids containsObject:threadId])
                   post();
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
    NSArray *pending = [next[@"questions"] valueForKey:@"id"];
    NSApp.dockTile.badgeLabel = pending.count ? @(pending.count).stringValue : nil;
#ifndef OR3_CHECK
    NSMutableArray *resolved = [_announced mutableCopy];
    [resolved removeObjectsInArray:pending];
    if (resolved.count)
        [UNUserNotificationCenter.currentNotificationCenter removeDeliveredNotificationsWithIdentifiers:resolved];
#endif
    for (NSDictionary *question in next[@"questions"]) {
        if (![_announced containsObject:question[@"id"]]) {
            BOOL approval = [question[@"kind"] isEqual:@"approval"];
            [self notify:approval ? @"An agent needs your approval." : @"An agent needs your answer." forItem:question];
        }
    }
    _announced = pending;
    NSString *replies = [preferences() stringForKey:@"replyNotifications"];
    for (NSDictionary *turn in next[@"finished"]) {
        if ([replies isEqual:@"always"] || ([replies isEqual:@"long"] &&
            NSDate.date.timeIntervalSince1970 - [turn[@"since"] doubleValue] / 1000. >= 120))
            [self notify:@"An agent finished working." forItem:turn];
    }
    _snapshot = next;
    [self awake];
}
- (void)online {
    [_workspace online];
}
- (void)offline {
    NSApp.dockTile.badgeLabel = nil;
    _snapshot = nil;
    [self show:@"Not running" icon:@"paused"];
    _pause.title = @"Start";
    _linkItem.hidden = YES;
    [self awake];
}
// Only the connector and the native shell supply the wording. A page cannot answer a question.
- (void)ask:(NSDictionary *)prompt then:(void (^)(BOOL))then {
    NSString *origin = prompt[@"origin"], *kind = prompt[@"kind"];
    // Only for the page the person is looking at. Anything else would be a surprise.
    if (origin && !([_workspace.origin isEqual:origin] && _workspace.inFront)) {
        then(NO);
        return;
    }
    // A loopback address alone doesn't identify the server this app started and pinned.
    if ([kind isEqual:@"allow_site"] && self.managedLocal && [_origin isEqual:origin] &&
        [_localServer.origin isEqual:origin]) {
        NSMutableDictionary *localPrompt = prompt.mutableCopy;
        localPrompt[@"title"] = @"Connect your local agents?";
        localPrompt[@"message"] = @"Your local OR3 workspace and its plugins can read chats with all connected agents "
                                   "on this Mac. They can send messages while agent access is unlocked.";
        localPrompt[@"confirm"] = @"Connect agents";
        localPrompt[@"cancel"] = @"Cancel";
        prompt = localPrompt;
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
    // A saved display may have been unplugged. Keep the title bar reachable.
    if (frame && NSScreen.mainScreen) {
        NSRect bounds = (window.screen ?: NSScreen.mainScreen).visibleFrame;
        NSRect rect = window.frame;
        rect.size.width = MIN(rect.size.width, bounds.size.width);
        rect.size.height = MIN(rect.size.height, bounds.size.height);
        rect.origin.x = MAX(NSMinX(bounds), MIN(rect.origin.x, NSMaxX(bounds) - rect.size.width));
        rect.origin.y = MAX(NSMinY(bounds), MIN(rect.origin.y, NSMaxY(bounds) - rect.size.height));
        [window setFrame:rect display:NO];
    }
    NSData *colour = [preferences() dataForKey:@"windowColour"];
    [self paint:colour ? [NSKeyedUnarchiver unarchivedObjectOfClass:NSColor.class fromData:colour error:nil] : nil];
    for (NSNotificationName name in @[ NSWindowDidMoveNotification, NSWindowDidResizeNotification ])
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(placed:) name:name object:window];
    // A page in WebKit's own white changes nothing, so look again once it has loaded.
    for (NSString *path in @[ @"underPageBackgroundColor", @"loading", @"URL" ])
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
    else if ([path isEqual:@"URL"])
        [self fit];
    else if (!_view.loading)
        [self workspacePainted];
}
- (void)workspacePainted {
    [self paint:_view.hidden || self.panel ? _workspace.colour : _view.underPageBackgroundColor];
}
/// The title bar in the page's own colour, with text and buttons that stay readable on it.
- (void)paint:(NSColor *)colour {
    colour = [colour colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
    if (colour.alphaComponent < 1)
        return;
    NSWindow *window = _view.window;
    BOOL light = .299 * colour.redComponent + .587 * colour.greenComponent + .114 * colour.blueComponent > .5;
    window.appearance = [NSAppearance appearanceNamed:light ? NSAppearanceNameAqua : NSAppearanceNameDarkAqua];
    // A panel goes with the page beneath it, light or dark.
    _view.appearance = self.panel ? window.appearance : nil;
    window.backgroundColor = self.panel ? [colour blendedColorWithFraction:dimmed ofColor:NSColor.blackColor] : colour;
    [preferences() setObject:[NSKeyedArchiver archivedDataWithRootObject:colour requiringSecureCoding:YES error:nil]
                      forKey:@"windowColour"];
}

// The two views in the one window
- (BOOL)inUse {
    return [[preferences() stringForKey:@"workspace"] isEqual:_origin];
}
- (BOOL)workspaceAgents {
    if (self.managedLocal)
        return YES;
    return _workspace ? _workspace.agents : [preferences() boolForKey:@"workspaceAgents"];
}
- (BOOL)managedLocal {
    return self.inUse && [[preferences() stringForKey:@"localServerOrigin"] isEqual:_origin];
}
- (void)prepareWorkspace {
    if (!_workspace) {
        _workspace = [[Workspace alloc] initWithOrigin:_origin
                                                script:_workspaceScript
                                             connector:_connector
                                                agents:self.workspaceAgents
                                                signIn:[[preferences() stringForKey:@"signsIn"] isEqual:_origin] &&
                                                    !(self.managedLocal && _localServer.manualSignIn)
                                           localServer:self.managedLocal ? _localServer : nil];
        _workspace.ui = self;
        _workspace.view.frame = _view.superview.bounds;
        _workspace.view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [_view.superview addSubview:_workspace.view positioned:NSWindowBelow relativeTo:(NSView *)_backdrop ?: _view];
    }
}
- (void)showWorkspace {
    // Never open a remembered port before the bundled process has claimed it.
    if (self.managedLocal && (_localVisit || ![_localServer.origin isEqual:_origin]))
        return;
    if (!_workspace) {
        [self prepareWorkspace];
        [_workspace load:@"/"];
    }
    _problem = nil;
    // The panel stays mounted. Discard pending navigation before returning to the workspace.
    if (!_view.hidden)
        [_view evaluateJavaScript:@"window.dispatchEvent(new Event('or3-panel-dismissed'))" completionHandler:nil];
    _view.hidden = YES;
    [self fit];
    [_view.window makeFirstResponder:_workspace.view.subviews.firstObject];
    // Everyone else's address stays in sight. Our own needs no reminder.
    _view.window.title = [_origin isEqual:usual] ? @"OR3" : [@"OR3 · " stringByAppendingString:hostOf(_origin)];
    [self workspacePainted];
}
/// The person left the app's screens for the server's page. A switch they had begun there would otherwise go on
/// unseen and take over the window. Connecting OpenRouter goes on, and so does signing in from the server's page.
- (void)cancelServerSwitch {
    if (!_screenSignIn || _screenSignIn != _signIns)
        return;
    _signIns++;
    if (_localVisit == _screenSignIn)
        [_localServer stop:nil];
    if (_browserSignIn == _screenSignIn)
        cancelSignIn();
}
- (void)backToWorkspace {
    if (_managingLocal)
        return;
    if (!_view.hidden) {
        [self cancelServerSwitch];
        for (dispatch_block_t cancel in _waiting.allValues)
            cancel();
    }
    [self showWorkspace];
}
- (void)showAgents {
    _view.hidden = NO;
    [self fit];
    [_view.window makeFirstResponder:_view];
}
/// The app's screens are a panel over the server's page. Its chats, and anything without a server, fill the window.
- (BOOL)panel {
    if (_view.hidden || !_workspace || !self.inUse)
        return NO;
    NSString *fragment = _view.URL.fragment ?: @"";
    return ![fragment hasPrefix:@"or3-mac=thread"] && ![fragment hasPrefix:@"or3-mac=offline"] &&
           ([_view.URL.path isEqual:@"/agents/this-mac"] || [fragment hasPrefix:@"or3-mac="]);
}
- (void)fit {
    BOOL panel = self.panel;
    NSView *whole = _view.superview;
    if (panel && !_backdrop) {
        _backdrop = [[Backdrop alloc] initWithFrame:whole.bounds];
        _backdrop.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        _backdrop.wantsLayer = YES;
        __weak Shell *weak = self;
        _backdrop.clicked = ^{
            [weak backToWorkspace];
        };
        _backdrop.resized = ^{
            [weak fit];
        };
        [whole addSubview:_backdrop positioned:NSWindowBelow relativeTo:_view];
    }
    _backdrop.hidden = !panel;
    _workspace.view.hidden = !_view.hidden && !panel;
    NSRect room = whole.bounds;
    // Hidden, it keeps its size for the next time.
    if (panel) {
        CGFloat width = MIN(NSWidth(room) - 32, 640), height = MIN(NSHeight(room) - 32, 640);
        _view.autoresizingMask = NSViewNotSizable;
        _view.frame = [whole backingAlignedRect:NSMakeRect(NSMidX(room) - width / 2, NSMidY(room) - height / 2, width, height)
                                        options:NSAlignAllEdgesNearest];
        _backdrop.panelFrame = [_backdrop convertRect:_view.frame fromView:whole];
        _backdrop.needsDisplay = YES;
    } else if (!_view.hidden && _view.autoresizingMask == NSViewNotSizable) {
        _view.frame = room;
        _view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    }
    if (panel || (!_view.hidden && _view.layer.cornerRadius)) {
        _view.wantsLayer = YES;
        _view.layer.masksToBounds = panel;
        _view.layer.cornerRadius = panel ? 12 : 0;
    }
    if (!_view.hidden && !panel)
        _view.window.title = @"OR3";
    [self workspacePainted];
}
- (void)screen:(NSString *)name {
    // Beneath it, so the panel has something to stand on. Keep an existing offline problem intact
    // until the user explicitly retries or switches servers.
    if (self.inUse && !_workspace && !_problem && ![name isEqual:@"offline"])
        [self showWorkspace];
    [_view callAsyncJavaScript:@"location.hash='or3-mac='+name"
                     arguments:@{@"name" : self.inUse ? [name stringByAppendingString:@"&server"] : name}
                       inFrame:nil
                inContentWorld:WKContentWorld.pageWorld
             completionHandler:^(id value, NSError *error) {
                 [self showAgents];
             }];
}
- (void)workspaceShowAgents {
    [self screen:@"agents"];
}
- (void)workspaceShow:(NSString *)part of:(NSString *)bindingID {
    // The panel remains mounted when dismissed. Reopening the same picker must reset its preview.
    [self screen:[NSString stringWithFormat:@"agents&%@=%@&request=%@", part, bindingID, NSUUID.UUID.UUIDString]];
}
/// How the server in use last looked. Kept, so the app's screens also match when it can't be reached.
- (NSDictionary *)look {
    NSDictionary *saved = [preferences() dictionaryForKey:@"look"];
    return self.inUse && [saved[@"origin"] isEqual:_origin] ? saved[@"look"] : nil;
}
- (void)workspaceLook:(NSDictionary *)look {
    if (!self.inUse || [look isEqual:self.look])
        return;
    [preferences() setObject:@{@"origin" : _origin, @"look" : look} forKey:@"look"];
    [self showLook];
}
- (void)showLook {
    [_view callAsyncJavaScript:@"window.__or3Look?.(look)"
                     arguments:@{@"look" : self.look ?: NSNull.null}
                       inFrame:nil
                inContentWorld:WKContentWorld.pageWorld
             completionHandler:nil];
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
    if (self.managedLocal) {
        if (_localVisit)
            return;
        Workspace *asking = _workspace;
        [self ask:@{@"kind" : @"localSignIn", @"origin" : _origin,
                    @"title" : @"Sign in as the owner of this Mac’s server?",
                    @"message" : @"OR3 will restart the local server. If you changed your password, enter it on the sign-in page.",
                    @"confirm" : @"Sign in", @"cancel" : @"Cancel"}
             then:^(BOOL yes) {
                 if (!yes || self.workspace != asking || !asking.inFront || self.quitting)
                     return;
                 [asking close];
                 self.workspace = nil;
                 [self resumeLocal:NO];
             }];
        return;
    }
    [self signIn:_origin
           reply:^(NSDictionary *status, NSString *error) {
               if (!status[@"problem"] || [status[@"problem"] isEqual:@"cancelled"])
                   return;
               self.problem = status[@"problem"];
               [self screen:@"offline"];
           }];
}
- (dispatch_block_t)workspaceOpenRouter:(NSDictionary *)query then:(void (^)(NSString *))then {
    NSUInteger mine = ++_signIns;
    return connectOpenRouter(query[@"code_challenge"], query[@"state"], query[@"client_id"], _origin, _view.window,
                             ^(NSString *code, NSString *problem) {
        if (mine != self.signIns) {
            then(nil);
            return;
        }
        if (![problem isEqual:@"cancelled"])
            or3_open();
        then(code);
    });
}

// The server
/// What the app's screens may know. Nothing here came from anywhere but the shell and the server's own answer.
- (NSDictionary *)about:(NSDictionary *)info {
    NSMutableDictionary *status = [@{
        @"origin" : info[@"origin"] ?: _origin,
        @"inUse" : @(self.inUse),
        @"workspaceAgents" : @(self.workspaceAgents),
        @"old" : info[@"old"] ?: @NO
    } mutableCopy];
    if (self.managedLocal && [status[@"origin"] isEqual:_origin]) {
        status[@"managedLocal"] = @YES;
        status[@"localStopped"] = @(_localStopped);
    }
    for (NSString *key in @[ @"name", @"problem", @"movedTo" ])
        status[key] = info[key];
    return status;
}
/// Asks the server in use where its relay is. When it can't say, the last answer still stands.
- (void)learn {
    NSString *origin = _origin;
    void (^learned)(NSDictionary *) = ^(NSDictionary *info) {
        if (!info[@"problem"] && [origin isEqual:self.origin])
            [self keep:info];
    };
    if (self.managedLocal)
        checkManagedServer(_localServer, learned);
    else
        checkServer(origin, learned);
}
- (void)keep:(NSDictionary *)info {
    _info = info;
    NSString *relay = info[@"relayUrl"];
    [preferences() setObject:relay forKey:@"relay"];
    [preferences() setObject:info[@"origin"] forKey:@"relayFrom"];
    [preferences() setObject:[info[@"appSignIn"] boolValue] ? info[@"origin"] : nil forKey:@"signsIn"];
    [_connector relay:relay of:info[@"origin"]];
}
- (void)use:(NSDictionary *)info grant:(NSDictionary *)grant {
    if (self.managedLocal && ![_origin isEqual:info[@"origin"]])
        [_localServer stop:nil];
    if (![info[@"origin"] isEqual:_origin] || !self.inUse) {
        agentClosePreview();
        [_workspace close];
        _workspace = nil;
    }
    _origin = info[@"origin"];
    [preferences() setObject:_origin forKey:@"siteOrigin"];
    [preferences() setObject:_origin forKey:@"workspace"];
    [self keep:info];
    [self showLook];
    if (grant.count) {
        [self prepareWorkspace];
        [self.workspace finishSignIn:grant];
    }
    [self showWorkspace];
}
/// Devices linked through the old server can't find this Mac through the new one.
- (void)leaving:(NSString *)next then:(void (^)(BOOL))then {
    if ([next isEqual:_origin]) {
        then(YES);
        return;
    }
    NSUInteger mine = _signIns;
    [_connector devices:^(NSArray *devices) {
        // Given up meanwhile, so there is nothing left to ask.
        if (mine != self.signIns) {
            then(NO);
            return;
        }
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
            @"message" : [NSString stringWithFormat:@"Devices you linked through %@ can’t reach this Mac until you "
                                                     "switch back or link them again.",
                                                    hostOf(self.origin)],
            @"confirm" : @"Switch",
            @"cancel" : @"Cancel"
        }
             then:then];
    }];
}
/// A crash between swapping folders and verifying the replacement leaves a journal.
/// Never start the unverified copy on the next launch.
- (void)stopAndRecover:(void (^)(BOOL))then {
    [_localServer stop:^{
        if (self.localServer.restorePending)
            [self.localServer archive:@"rollback" path:nil then:then];
        else
            then(YES);
    }];
}
/// A launch becomes a workspace only after validating the private handoff, pinned server and any switch consent.
- (void)startLocal:(BOOL)resume reply:(Answer)reply {
    if (_localVisit || _quitting || (resume && !self.managedLocal)) {
        reply([self about:@{@"problem" : @"cancelled"}], nil);
        return;
    }
    NSUInteger mine = _localVisit = ++_signIns;
    NSString *saved = [preferences() stringForKey:@"localServerOrigin"];
    void (^finish)(NSDictionary *, NSDictionary *, NSString *) = ^(NSDictionary *info, NSDictionary *grant, NSString *problem) {
        if (mine != self.signIns || self.quitting)
            problem = @"cancelled";
        if (!problem && ![self.localServer.origin isEqual:info[@"origin"]])
            problem = @"unreachable";
        self.localVisit = 0;
        if (problem) {
            [self.localServer stop:nil];
            reply([self about:@{@"problem" : problem}], nil);
            return;
        }
        [preferences() setObject:info[@"origin"] forKey:@"localServerOrigin"];
        self.localStopped = NO;
        [self use:info grant:resume ? nil : grant];
        reply([self about:info], nil);
    };
    [self stopAndRecover:^(BOOL recovered) {
        if (!recovered) {
            finish(nil, nil, @"unreachable");
            return;
        }
        if (mine != self.signIns || self.quitting) {
            finish(nil, nil, @"cancelled");
            return;
        }
        [self.localServer startCreating:!saved && !resume resume:resume then:^(NSDictionary *grant) {
            NSString *origin = self.localServer.origin;
            if (!grant || !origin || (saved && ![saved isEqual:origin]) || mine != self.signIns) {
                finish(nil, nil, @"unreachable");
                return;
            }
            checkManagedServer(self.localServer, ^(NSDictionary *info) {
                if (mine != self.signIns || ![origin isEqual:self.localServer.origin] || info[@"problem"] ||
                    ![info[@"accounts"] boolValue] || ![info[@"appSignIn"] boolValue]) {
                    finish(nil, nil, @"unreachable");
                    return;
                }
                [self leaving:origin then:^(BOOL yes) {
                    if (!yes) {
                        finish(nil, nil, @"cancelled");
                        return;
                    }
                    [self.localServer finishRestore:^(BOOL ready) {
                        finish(info, grant, ready ? nil : @"unreachable");
                    }];
                }];
            });
        }];
    }];
}
/// On relaunch leave the existing session alone, including an explicit sign-out.
- (void)resumeLocal:(BOOL)resume {
    NSView *whole = _view.superview;
    NSProgressIndicator *spinner = [[NSProgressIndicator alloc] initWithFrame:NSMakeRect(
        NSMidX(whole.bounds) - 12, NSMidY(whole.bounds) - 12, 24, 24)];
    spinner.style = NSProgressIndicatorStyleSpinning;
    spinner.autoresizingMask = NSViewMinXMargin | NSViewMaxXMargin | NSViewMinYMargin | NSViewMaxYMargin;
    _view.hidden = YES;
    [whole addSubview:spinner];
    [spinner startAnimation:nil];
    [self startLocal:resume reply:^(NSDictionary *status, NSString *error) {
        [spinner removeFromSuperview];
        if (status[@"problem"] && self.managedLocal && !self.quitting) {
            self.problem = @"unreachable";
            if (self.view.loading || !self.view.URL || [self.view.URL.path isEqual:@"/boot.html"]) {
                [self.view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"tauri://localhost/#or3-mac=offline&server"]]];
                [self showAgents];
            } else
                [self screen:@"offline"];
        }
    }];
}
- (void)configureLocalServer:(NSString *)resources {
    _localServer = [[LocalServer alloc] initWithResources:resources];
    __weak Shell *weak = self;
    _localServer.lost = ^{
        Shell *self = weak;
        if (self.managedLocal && !self.quitting && !self.localVisit && !self.managingLocal)
            [self workspaceFailed:@"unreachable"];
    };
}
/// Validate a restored folder with the bundled process before opening any page or
/// discarding the journal. Clear this origin's cache so it can't re-sync newer data.
- (void)verifyRestored:(void (^)(BOOL))then {
    [_localServer startCreating:NO resume:NO then:^(NSDictionary *grant) {
        if (!grant || ![self.localServer.origin isEqual:self.origin]) {
            then(NO);
            return;
        }
        checkManagedServer(self.localServer, ^(NSDictionary *info) {
            if (info[@"problem"] || ![info[@"origin"] isEqual:self.origin] ||
                ![info[@"accounts"] boolValue] || ![info[@"appSignIn"] boolValue]) {
                then(NO);
                return;
            }
            [self.localServer archive:@"commit" path:nil then:^(BOOL committed) {
                if (!committed) {
                    then(NO);
                    return;
                }
                [self.localServer finishRestore:^(BOOL ready) {
                    if (ready) {
                        self.localStopped = NO;
                        [self use:info grant:grant];
                    }
                    then(ready);
                }];
            }];
        });
    }];
}
- (void)maintain:(NSString *)action file:(NSString *)path then:(void (^)(NSString *))done {
    BOOL running = [_localServer.origin isEqual:_origin];
    _signIns++;
    cancelSignIn();
    agentClosePreview();
    [_workspace close];
    _workspace = nil;
    _problem = @"unreachable";
    [self showAgents];
    void (^resume)(NSString *) = ^(NSString *result) {
        [self startLocal:YES reply:^(NSDictionary *status, NSString *error) {
            if (error || status[@"problem"]) {
                done(@"failed");
                return;
            }
            if (path)
                [self screen:@"settings"];
            done(result);
        }];
    };
    [self stopAndRecover:^(BOOL ready) {
        if (!ready) {
            done(@"failed");
        } else if ([action isEqual:@"stop"]) {
            self.localStopped = YES;
            done(@"ok");
        } else if (!path) {
            resume(@"ok");
        } else {
            [self.localServer archive:action path:path then:^(BOOL saved) {
                if (!saved || [action isEqual:@"backup"]) {
                    (running ? resume : done)(saved ? @"ok" : @"failed");
                    return;
                }
                [self verifyRestored:^(BOOL verified) {
                    if (verified) {
                        done(@"ok");
                        return;
                    }
                    // Once the journal moved, the replacement is final. A restart
                    // will retry clearing WebKit before it can sync to the server.
                    if (!self.localServer.restorePending) {
                        [self.localServer stop:^{ done(@"restore-restart"); }];
                        return;
                    }
                    [self stopAndRecover:^(BOOL recovered) {
                        if (running && recovered)
                            resume(@"rolled-back");
                        else
                            done(recovered ? @"rolled-back" : @"failed");
                    }];
                }];
            }];
        }
    }];
}
- (void)chooseArchive:(NSString *)action then:(void (^)(NSString *))done {
    BOOL restore = [action isEqual:@"restore"];
    NSSavePanel *panel = restore ? NSOpenPanel.openPanel : NSSavePanel.savePanel;
    panel.title = restore ? @"Restore local server" : @"Back up local server";
    panel.message = restore ? @"Choose an OR3 backup made by this installation." :
        @"Choose a new filename. Existing backups can’t be overwritten.";
    if (!restore)
        panel.nameFieldStringValue = [NSString stringWithFormat:@"OR3-%.0f.or3backup", NSDate.date.timeIntervalSince1970];
    [panel beginSheetModalForWindow:_view.window completionHandler:^(NSModalResponse result) {
        if (result != NSModalResponseOK) {
            done(@"cancelled");
            return;
        }
        NSString *path = panel.URL.path;
        if (!restore && !path.pathExtension.length)
            path = [path stringByAppendingPathExtension:@"or3backup"];
        if (!panel.URL.isFileURL || ![path.pathExtension isEqual:@"or3backup"]) {
            done(@"failed");
            return;
        }
        if (!restore) {
            [self maintain:action file:path then:done];
            return;
        }
        [self ask:@{@"kind": @"restore", @"title": @"Replace local server data?",
            @"message": @"Restoring replaces your local server. You may need to sign in again. "
                         "Unsynced changes on this Mac will be lost. OR3 keeps a copy of the previous server folder.",
            @"confirm": @"Restore", @"cancel": @"Cancel"} then:^(BOOL yes) {
            if (yes)
                [self maintain:action file:path then:done];
            else
                done(@"cancelled");
        }];
    }];
}
- (void)remoteAccess:(NSDictionary *)message reply:(Answer)reply {
    NSString *action = message[@"action"], *device = message[@"deviceId"];
    NSString *screen = [_view.URL.fragment componentsSeparatedByString:@"&"].firstObject;
    NSString *error = @"Remote access unavailable.";
    BOOL valid = [screen isEqual:@"or3-mac=settings"] || ([action isEqual:@"status"] && [screen isEqual:@"or3-mac=server"]);
    NSArray *actions = @[ @"status", @"enable", @"disable", @"private", @"shared", @"revoke", @"pair",
                          @"copy", @"keepAwake", @"allowSleep", @"approve", @"decline", @"invite" ];
    if (!valid || ![actions containsObject:action] || !_localServer.remoteDirectory || !self.managedLocal ||
        ![_localServer.origin isEqual:_origin] || _view.hidden || _quitting || _managingLocal || _localVisit ||
        ![_view.URL.path isEqual:@"/agents/this-mac"] || (device && !matches(device, @"^[A-Za-z0-9_.:-]{1,128}$"))) {
        reply(nil, error);
        return;
    }
    void (^receive)(NSDictionary *) = ^(NSDictionary *result) {
        if (!result || !self.managedLocal || ![self.localServer.origin isEqual:self.origin] || self.view.hidden ||
            ![[self.view.URL.fragment componentsSeparatedByString:@"&"].firstObject isEqual:screen]) {
            reply(nil, error);
            return;
        }
        NSMutableDictionary *status = result.mutableCopy;
        NSString *authorization = status[@"authorizeUrl"];
        [status removeObjectForKey:@"authorizeUrl"];
        BOOL ok = YES;
        if (authorization) {
            NSURL *url = [NSURL URLWithString:authorization];
            ok = [action isEqual:@"enable"] && [originOf(url) isEqual:self.localServer.remoteDirectory] &&
                 [url.path isEqual:@"/remote-access/authorize"] && openLink(url);
        } else if ([action isEqual:@"copy"]) {
            NSString *address = status[@"origin"];
            ok = [status[@"state"] isEqual:@"ready"] && address && secure([NSURL URLWithString:address]);
            if (ok) {
                [NSPasteboard.generalPasteboard clearContents];
                ok = [NSPasteboard.generalPasteboard setString:address forType:NSPasteboardTypeString];
            }
        } else if ([action isEqual:@"invite"]) {
            if ([status[@"mode"] isEqual:@"shared"] && [status[@"state"] isEqual:@"ready"]) {
                [self.localServer access:action window:self.view.window then:^(BOOL opened) {
                    reply(opened ? status : nil, opened ? nil : error);
                }];
                return;
            }
            ok = NO;
        }
        reply(ok ? status : nil, ok ? nil : error);
    };
    if ([action isEqual:@"enable"]) {
        // Binding another account to this Mac can grant access to the local owner's chats.
        [self touch:@"enable remote access to your local OR3 workspace"
              plain:^{ reply(nil, @"Set a Mac password to enable remote access."); }
               then:^(BOOL yes) {
            if (!self.managedLocal || ![self.localServer.origin isEqual:self.origin] || self.view.hidden ||
                ![[self.view.URL.fragment componentsSeparatedByString:@"&"].firstObject isEqual:screen]) {
                reply(nil, error);
                return;
            }
            [self.localServer remote:yes ? @"enable" : @"status" device:nil then:receive];
        }];
    } else {
        [_localServer remote:action device:device then:receive];
    }
}
/// Only a visible Settings page in the bundled shell can request these fixed actions.
- (void)manageLocal:(NSString *)action reply:(Answer)reply {
    NSString *screen = [_view.URL.fragment componentsSeparatedByString:@"&"].firstObject;
    if (!self.managedLocal || !_localServer || _localVisit || _managingLocal || _quitting || _view.hidden ||
        ![_view.URL.path isEqual:@"/agents/this-mac"] || ![screen isEqual:@"or3-mac=settings"] ||
        ![@[@"copy", @"admin", @"credentials", @"backup", @"restore", @"start", @"stop", @"restart"] containsObject:action]) {
        reply(@"cancelled", nil);
        return;
    }
    _managingLocal = YES;
    void (^done)(NSString *) = ^(NSString *result) {
        self.managingLocal = NO;
        reply(result, nil);
        if (self.loggingOut)
            or3_quit();
    };
    if ([action isEqual:@"copy"]) {
        NSPasteboard *board = NSPasteboard.generalPasteboard;
        [board clearContents];
        done([board setString:_origin forType:NSPasteboardTypeString] ? @"ok" : @"failed");
    } else if ([action isEqual:@"credentials"] || [action isEqual:@"admin"]) {
        [_localServer access:action window:_view.window then:^(BOOL ok) {
            done(ok ? @"ok" : @"failed");
        }];
    } else if ([action isEqual:@"backup"] || [action isEqual:@"restore"]) {
        [self touch:[action isEqual:@"backup"] ? @"back up your local OR3 server" : @"restore your local OR3 server"
              plain:^{ done(@"failed"); }
               then:^(BOOL yes) {
                   if (yes)
                       [self chooseArchive:action then:done];
                   else
                       done(@"cancelled");
               }];
    } else {
        [self maintain:action file:nil then:done];
    }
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
                         [self use:info grant:nil];
                         reply([self about:info], nil);
                         return;
                     }
                     self.browserSignIn = mine;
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
                         [self use:info grant:handed];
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
        @"message" : @"You’ll be signed out here. Changes that haven’t synced yet are lost. Nothing is deleted from "
                      "the server.",
        @"confirm" : @"Remove",
        @"cancel" : @"Cancel"
    }
         then:^(BOOL yes) {
             if (!yes) {
                 reply([self about:self.info], nil);
                 return;
             }
             if (self.managedLocal && ![self.localServer resetRemote]) {
                 reply(nil, @"Couldn’t turn off remote access.");
                 return;
             }
             self.signIns++;
             cancelSignIn();
             if (!self.workspace)
                 [self prepareWorkspace];
             if (self.managedLocal)
                 [self.localServer stop:nil];
             agentClosePreview();
             Workspace *workspace = self.workspace;
             self.workspace = nil;
             [preferences() removeObjectForKey:@"workspace"];
             [preferences() removeObjectForKey:@"siteOrigin"];
             [preferences() removeObjectForKey:@"look"];
             self.origin = usual;
             self.info = nil;
             self.problem = nil;
             [self showLook];
             [self showAgents];
             [self.connector relay:nil of:usual];
             [self learn];
             [workspace forget:^{
                 reply([self about:nil], nil);
             }];
         }];
}
/// Answers once: with what the server said, or "cancelled" as soon as the person leaves the app's screens.
- (Answer)wait:(NSString *)origin reply:(Answer)reply {
    NSUUID *key = NSUUID.UUID;
    Answer once = ^(id value, NSString *error) {
        if (!self.waiting[key])
            return;
        [self.waiting removeObjectForKey:key];
        reply(value, error);
    };
    _waiting = _waiting ?: [NSMutableDictionary new];
    __weak Shell *weak = self;
    _waiting[key] = ^{
        once([weak about:@{@"origin" : origin, @"problem" : @"cancelled"}], nil);
    };
    return once;
}
- (void)server:(NSDictionary *)m reply:(Answer)reply {
    NSString *action = m[@"action"];
    NSDictionary *typed = [m[@"address"] isKindOfClass:NSString.class] ? cleanAddress(m[@"address"]) : nil;
    if ([action isEqual:@"status"]) {
        NSMutableDictionary *status = [[self about:_info] mutableCopy];
        status[@"problem"] = _problem;
        reply(status, nil);
    } else if (_managingLocal) {
        reply([self about:@{@"problem" : @"cancelled"}], nil);
    } else if ([action isEqual:@"check"] || [action isEqual:@"signIn"]) {
        NSString *origin = m[@"address"] ? typed[@"origin"] : _origin;
        if (!origin)
            reply([self about:@{@"origin" : @"", @"problem" : typed[@"problem"] ?: @"address"}], nil);
        else if ([[preferences() stringForKey:@"localServerOrigin"] isEqual:origin])
            // A typed address never authorizes launching a process or trusting a saved loopback port.
            reply([self about:@{@"origin" : origin, @"problem" : @"unreachable"}], nil);
        else if ([action isEqual:@"check"]) {
            Answer once = [self wait:origin reply:reply];
            checkServer(origin, ^(NSDictionary *info) {
                once([self about:info], nil);
            });
        } else if (_view.hidden)
            // Sent just before the person left.
            reply([self about:@{@"origin" : origin, @"problem" : @"cancelled"}], nil);
        else {
            [self signIn:origin reply:[self wait:origin reply:reply]];
            _screenSignIn = _signIns;
        }
    } else if ([action isEqual:@"cancelServer"]) {
        [self cancelServerSwitch];
        reply([self about:_info], nil);
    } else if ([action isEqual:@"cancel"]) {
        _signIns++;
        cancelSignIn();
        reply([self about:_info], nil);
    } else if ([action isEqual:@"open"] && self.inUse) {
        // If the workspace isn't available the panel stays open for a retry.
        if (matches(m[@"threadId"], @"^[A-Za-z0-9_-]{1,128}$")) {
            [self thread:m[@"threadId"]
                    then:^(BOOL opened) {
                        reply(opened ? [self about:self.info] : nil, opened ? nil : @"OR3 couldn’t do that.");
                    }];
            return;
        }
        [self backToWorkspace];
        reply([self about:_info], nil);
    } else if ([action isEqual:@"forget"] && self.inUse)
        [self forget:reply];
    else
        reply(nil, @"OR3 couldn’t do that.");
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
    [self setShortcut:nil];
    if (_quickHandler)
        RemoveEventHandler(_quickHandler);
    agentClosePreview();
    [_localServer stop:^{
        self.didStop = YES;
        if (self.loggingOut)
            [self mayLogOut:YES];
        else
            or3_exit();
    }];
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
        } else if ([key isEqual:@"quickChatKey"]) {
            if (![@[ @"option-space", @"control-shift-space", @"command-option-shift-a" ] containsObject:value])
                return nil;
        } else if ([key isEqual:@"replyNotifications"]) {
            if (![@[ @"never", @"long", @"always" ] containsObject:value])
                return nil;
        } else if (![@[ @"startAtLogin", @"automaticUpdates", @"keepAwake", @"agentNotifications", @"notificationDetails", @"quickChat" ] containsObject:key] ||
                   CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID())
            return nil;
    }
    if (changes[@"quickChat"] || changes[@"quickChatKey"]) {
#ifdef OR3_CHECK
        return nil;
#else
        NSString *key = changes[@"quickChatKey"] ?: quickChatKey();
        BOOL enabled = changes[@"quickChat"] ? [changes[@"quickChat"] boolValue] : _quickKey != NULL;
        if (changes.count > 1 || ![self setShortcut:enabled ? key : nil])
            return nil;
        [defaults setObject:key forKey:@"quickChatKey"];
        [defaults setBool:enabled forKey:@"quickChat"];
#endif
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
    for (NSString *key in @[ @"keepAwake", @"automaticUpdates", @"agentNotifications", @"notificationDetails", @"replyNotifications" ])
        if (changes[key]) {
#ifdef OR3_CHECK
            [defaults registerDefaults:@{key : changes[key]}];
#else
            [defaults setObject:changes[key] forKey:key];
#endif
        }
    [self awake];
    NSMutableDictionary *result = [@{
        // Objective-C boxes comparisons as numbers. The WebKit switches require booleans.
        @"startAtLogin" : login.status == SMAppServiceStatusEnabled ? @YES : @NO,
        @"quickChat" : _quickKey ? @YES : @NO,
        @"quickChatKey" : quickChatKey(),
        @"quickChatUnavailable" : !_quickKey && [defaults boolForKey:@"quickChat"] ? @YES : @NO,
        @"agentNotifications" : @([defaults boolForKey:@"agentNotifications"]),
        @"notificationDetails" : @([defaults boolForKey:@"notificationDetails"]),
        @"replyNotifications" : [defaults stringForKey:@"replyNotifications"] ?: @"long",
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
    NSString *error = @"OR3 couldn’t do that.";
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
    } else if ([cmd isEqual:@"retryConnector"]) {
        [_connector start];
        reply(nil, nil);
    } else if ([cmd isEqual:@"look"]) {
        reply(self.look, nil);
    } else if ([cmd isEqual:@"finder"]) {
        agentFinder(_view, _connector, m, reply);
    } else if ([cmd isEqual:@"settings"]) {
        NSDictionary *changes = m[@"change"];
#ifndef OR3_CHECK
        // Only the explicit switch in Mac settings can bring up a system permission prompt.
        if ([changes isKindOfClass:NSDictionary.class] && changes[@"agentNotifications"] == (__bridge id)kCFBooleanTrue) {
            if (changes.count != 1) {
                reply(nil, error);
                return;
            }
            [UNUserNotificationCenter.currentNotificationCenter
                requestAuthorizationWithOptions:UNAuthorizationOptionAlert
                              completionHandler:^(BOOL granted, NSError *problem) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    NSDictionary *result = granted ? [self settings:changes] : nil;
                    reply(result, result ? nil : error);
                });
            }];
            return;
        }
#endif
        NSDictionary *result = [self settings:changes];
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
    } else if ([cmd isEqual:@"localServer"]) {
        reply(_localServer.status ?: @"unavailable", nil);
    } else if ([cmd isEqual:@"manageLocalServer"]) {
        [self manageLocal:m[@"action"] reply:reply];
    } else if ([cmd isEqual:@"remoteAccess"]) {
        [self remoteAccess:m reply:reply];
    } else if ([cmd isEqual:@"startLocalServer"]) {
        NSString *screen = [_view.URL.fragment componentsSeparatedByString:@"&"].firstObject;
        if (!_localServer || _view.hidden || _localVisit || _managingLocal || ![_view.URL.path isEqual:@"/agents/this-mac"] ||
            !((!self.managedLocal && [screen isEqual:@"or3-mac=server"]) ||
              (self.managedLocal && _problem && [screen isEqual:@"or3-mac=offline"]))) {
            reply([self about:@{@"problem" : @"cancelled"}], nil);
            return;
        }
        [self startLocal:self.managedLocal reply:[self wait:_origin reply:reply]];
        _screenSignIn = _signIns;
    } else if ([cmd isEqual:@"localServers"]) {
        // OR3 Cloud, the next two dev ports and the development Compose default.
        findLocalServers(@[ @3000, @3001, @3002, @3100 ], ^(NSArray *origins) {
            reply(origins, nil);
        });
    } else if ([cmd isEqual:@"openRouter"]) {
        if (!matches(m[@"challenge"], @"^[A-Za-z0-9_-]{43}$") || !matches(m[@"state"], @"^[a-f0-9]{32}$")) {
            reply(nil, error);
            return;
        }
        // One browser session at a time, so signing in to a server makes way.
        _signIns++;
        connectOpenRouter(m[@"challenge"], m[@"state"], nil, nil, _view.window, ^(NSString *code, NSString *problem) {
            if (![problem isEqual:@"cancelled"])
                or3_open();
            reply(code, code || [problem isEqual:@"cancelled"] ? nil : error);
        });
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
    if (shell.quitting || shell.managingLocal)
        return false;
    shell.quitting = YES;
    if ([shell.snapshot[@"running"] count])
        [shell ask:@{
            @"title" : @"Quit while an agent is working?",
            @"message" : @"Quitting stops your agents and disconnects your other devices.",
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
        @"replyNotifications" : @"long",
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
    [shell configureLocalServer:NSBundle.mainBundle.resourcePath];
    [shell restoreWindow];
    // Started by macOS at login: only the menu bar, until someone opens it.
    NSAppleEventDescriptor *launch = NSAppleEventManager.sharedAppleEventManager.currentAppleEvent;
    if ([launch paramDescriptorForKeyword:keyAEPropData].enumCodeValue != keyAELaunchedAsLogInItem) {
#ifdef OR3_CHECK
        if (!offScreen())
#endif
            [shell.view.window makeKeyAndOrderFront:nil];
    }
    [shell menu];
    WKUserContentController *controller = shell.view.configuration.userContentController;
    // The first document is empty. Drop all of Wry's generic IPC and Tauri scripts
    // before navigating to the application. Only this main-frame bridge remains.
    [controller removeAllUserScripts];
    [controller removeScriptMessageHandlerForName:@"ipc"];
    [controller addScriptMessageHandlerWithReply:shell contentWorld:WKContentWorld.pageWorld name:@"or3"];
    NSString *bridge = @(script);
    if (shell.localServer.remoteDirectory)
        bridge = [bridge stringByReplacingOccurrencesOfString:@"/*remote-access*/false" withString:@"true"];
    [controller addUserScript:[[WKUserScript alloc] initWithSource:bridge
                                                     injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                  forMainFrameOnly:YES]];
    if ([[preferences() stringForKey:@"relayFrom"] isEqual:shell.origin])
        [shell.connector relay:[preferences() stringForKey:@"relay"] of:shell.origin];
    [shell.connector start];
    if (!shell.managedLocal)
        [shell learn];
    // Someone may change the relay in Admin while this Mac stays on for weeks.
    [NSTimer scheduledTimerWithTimeInterval:30 * 60
                                    repeats:YES
                                      block:^(NSTimer *timer) {
                                          [shell learn];
                                      }]
        .tolerance = 5 * 60;
    if (shell.inUse && !shell.managedLocal)
        [shell showWorkspace];
#ifdef OR3_CHECK
    runCheck();
#endif
    [shell.view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"tauri://localhost/"]]];
    if (shell.managedLocal)
        [shell resumeLocal:YES];
}
