#import "shell.h"

/// This list lives for this app session and only contains successful Save panel destinations.
NSMenuItem *agentDownloadsMenu(void);
void agentSaved(NSURL *file);
void agentClosePreview(void);
/// The bundled window names a thread or media ID, never a local path.
void agentFinder(WKWebView *view, Connector *connector, NSDictionary *message, Answer reply);
