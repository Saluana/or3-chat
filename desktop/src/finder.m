#import "finder.h"
#import <Quartz/Quartz.h>

@interface AgentPreview : NSPanel
@property NSURL *temporaryDirectory;
@end

@implementation AgentPreview
- (void)cancelOperation:(id)sender { [self close]; }
- (void)close {
    [(QLPreviewView *)self.contentView close];
    self.contentView = nil;
    if (_temporaryDirectory) {
        [NSFileManager.defaultManager removeItemAtURL:_temporaryDirectory error:nil];
        _temporaryDirectory = nil;
    }
    [super close];
}
@end

static AgentPreview *preview;
static NSUInteger generation;
void agentClosePreview(void) {
    generation++;
    [preview close];
    preview = nil;
}

static void quickLook(NSURL *file, NSURL *temporaryDirectory) {
    agentClosePreview();
    NSRect frame = NSMakeRect(0, 0, 700, 510);
    preview = [[AgentPreview alloc] initWithContentRect:frame
                                            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable
                                              backing:NSBackingStoreBuffered defer:NO];
    preview.releasedWhenClosed = NO;
    preview.temporaryDirectory = temporaryDirectory;
    preview.title = file.lastPathComponent;
    QLPreviewView *content = [[QLPreviewView alloc] initWithFrame:frame];
    preview.contentView = content;
    content.previewItem = file;
    [preview center];
    [preview makeKeyAndOrderFront:nil];
}

@interface AgentDownloads : NSObject
@property NSMenu *menu;
@end

static AgentDownloads *downloads;

@implementation AgentDownloads
- (void)clear:(id)sender {
    [_menu removeAllItems];
    [_menu addItemWithTitle:@"No Recent Downloads" action:NULL keyEquivalent:@""];
}
- (void)reveal:(NSMenuItem *)sender {
    [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[sender.representedObject]];
}
- (void)preview:(NSMenuItem *)sender {
    quickLook(sender.representedObject, nil);
}
- (void)add:(NSURL *)file {
    if (_menu.numberOfItems == 1) {
        [_menu removeAllItems];
        [_menu addItem:NSMenuItem.separatorItem];
        [_menu addItemWithTitle:@"Clear Menu" action:@selector(clear:) keyEquivalent:@""].target = self;
    }
    for (NSMenuItem *item in _menu.itemArray)
        if ([item.representedObject isEqual:file]) [_menu removeItem:item];
    if (_menu.numberOfItems >= 12) [_menu removeItemAtIndex:9];
    NSMenuItem *item = [_menu insertItemWithTitle:file.lastPathComponent action:NULL keyEquivalent:@"" atIndex:0];
    item.toolTip = file.path;
    item.representedObject = file;
    item.submenu = [[NSMenu alloc] initWithTitle:file.lastPathComponent];
    NSMenuItem *reveal = [item.submenu addItemWithTitle:@"Show in Finder" action:@selector(reveal:) keyEquivalent:@""];
    NSMenuItem *look = [item.submenu addItemWithTitle:@"Quick Look" action:@selector(preview:) keyEquivalent:@""];
    reveal.target = look.target = self;
    reveal.representedObject = look.representedObject = file;
}
@end

NSMenuItem *agentDownloadsMenu(void) {
    downloads = [AgentDownloads new];
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:@"Recent Downloads" action:NULL keyEquivalent:@""];
    downloads.menu = [[NSMenu alloc] initWithTitle:item.title];
    item.submenu = downloads.menu;
    [downloads clear:nil];
    return item;
}

void agentSaved(NSURL *file) {
    dispatch_async(dispatch_get_main_queue(), ^{
        [downloads add:file];
    });
}

static NSDictionary *named(NSArray *items, NSString *identifier) {
    for (NSDictionary *item in items)
        if ([item[@"id"] isEqual:identifier]) return item;
    return nil;
}

static BOOL showFolder(NSDictionary *state, NSString *identifier) {
    NSDictionary *thread = named(state[@"threads"], identifier);
    NSDictionary *binding = named(state[@"bindings"], thread[@"bindingId"]);
    if (![binding[@"protocol"] isEqual:@"acp"]) return NO;
    NSDictionary *folder = thread[@"workingDirectory"] ?: binding[@"workingDirectory"];
    NSString *path = folder[@"path"];
    if (![folder[@"isDefaultSafeDir"] isEqual:@YES] && ![folder[@"hostConfirmed"] isEqual:@YES]) return NO;
    if (![path isKindOfClass:NSString.class] || ![path hasPrefix:@"/"]) return NO;
    return [NSWorkspace.sharedWorkspace selectFile:nil inFileViewerRootedAtPath:path];
}

// A fixed, non-executable name in a private directory. No page-supplied filename or extension.
static BOOL showMedia(NSString *base64, NSString *suffix) {
    if (![base64 isKindOfClass:NSString.class] || base64.length > 32 * 1024 * 1024) return NO;
    NSData *bytes = [[NSData alloc] initWithBase64EncodedString:base64 options:0];
    if (!bytes.length) return NO;
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *directory = [files.temporaryDirectory URLByAppendingPathComponent:NSUUID.UUID.UUIDString isDirectory:YES];
    if (![files createDirectoryAtURL:directory withIntermediateDirectories:NO
                          attributes:@{NSFilePosixPermissions: @0700} error:nil]) return NO;
    NSURL *file = [directory URLByAppendingPathComponent:[@"Preview." stringByAppendingString:suffix]];
    if (![bytes writeToURL:file options:NSDataWritingWithoutOverwriting error:nil]) {
        [files removeItemAtURL:directory error:nil];
        return NO;
    }
    quickLook(file, directory);
    return YES;
}

void agentFinder(WKWebView *view, Connector *connector, NSDictionary *message, Answer reply) {
    NSString *thread = message[@"threadId"];
    NSString *media = message[@"mediaId"];
    NSString *error = @"This item is unavailable.";
    NSDictionary *formats = @{@"image/png": @"png", @"image/jpeg": @"jpg", @"image/webp": @"webp",
                              @"image/gif": @"gif", @"application/pdf": @"pdf", @"text/plain": @"txt",
                              @"text/markdown": @"txt", @"text/csv": @"csv", @"application/json": @"json",
                              @"audio/mpeg": @"mp3", @"audio/wav": @"wav", @"video/mp4": @"mp4"};
    NSString *suffix = [message[@"mimeType"] isKindOfClass:NSString.class] ? formats[message[@"mimeType"]] : nil;
    if (!view.window.isKeyWindow || view.hiddenOrHasHiddenAncestor || !matches(thread, @"[a-zA-Z0-9_-]{1,128}") ||
        (media && (!suffix || !matches(media, @"[a-f0-9-]{1,128}")))) {
        reply(nil, error);
        return;
    }
    NSString *path = media ? [NSString stringWithFormat:@"/api/threads/%@/media/%@", thread, media] : @"/api/state";
    // Only the last request from the current window may open UI after the connector answers.
    NSUInteger current = ++generation;
    static NSInteger request;
    [connector window:@{@"method": @"GET", @"path": path, @"id": @(--request)}
                reply:^(NSDictionary *response, NSString *problem) {
                    if (generation != current || ![response[@"status"] isEqual:@200] ||
                        !view.window.isKeyWindow || view.hiddenOrHasHiddenAncestor) {
                        reply(nil, error);
                        return;
                    }
                    NSDictionary *body = response[@"body"];
                    BOOL success = media ? showMedia(body[@"dataBase64"], suffix) : showFolder(body, thread);
                    reply(nil, success ? nil : error);
                } event:nil];
}
