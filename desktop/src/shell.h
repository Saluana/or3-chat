#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

typedef void (^Answer)(id, NSString *);
typedef void (^Event)(NSDictionary *);
typedef void (^Response)(NSDictionary *);
/// One frame as base64, or nil and why the pipe ended.
typedef void (^PipeEvent)(NSString *data, NSString *ended);

@class Connector;
@protocol ConnectorUI
- (void)status:(NSDictionary *)snapshot;
- (void)ask:(NSDictionary *)prompt then:(void (^)(BOOL))then;
/// This question no longer matters, on screen or still waiting for its turn.
- (void)withdraw:(NSString *)question;
- (void)online;
- (void)offline;
- (void)stopped;
@end

@interface Connector : NSObject
@property(weak) id<ConnectorUI> ui;
@property(readonly) BOOL ready;
- (void)start;
- (void)stop;
- (void)power:(NSString *)state;
- (void)pause:(BOOL)paused;
- (void)refresh;
- (void)resetWindow;
- (void)window:(NSDictionary *)message reply:(Answer)reply event:(Event)event;
/// The server in use, and its relay. Sent again whenever the connector starts.
- (void)relay:(NSString *)url of:(NSString *)server;
/// nil when the connector can't answer.
- (void)devices:(void (^)(NSArray *))then;
/// A live, authenticated pipe allowed to read this chat, or nil.
- (void)chatPipe:(NSString *)threadId origin:(NSString *)origin then:(void (^)(NSNumber *))then;
/// nil when the connector isn't there. `origin` is what the shell saw, never what a page said.
- (NSNumber *)openPipe:(NSString *)origin event:(PipeEvent)event;
- (BOOL)pipe:(NSNumber *)pipe send:(NSString *)data;
- (void)closePipe:(NSNumber *)pipe;
@end

// The app's bundled server and the certificate reported over its private pipe.
typedef void (^TrustAnswer)(NSURLSessionAuthChallengeDisposition, NSURLCredential *);
@interface LocalServer : NSObject
- (instancetype)initWithResources:(NSString *)resources;
@property(readonly) NSString *origin;
@property(readonly) NSString *status;
@property(readonly) BOOL manualSignIn;
@property(readonly) NSString *remoteDirectory;
- (void)remote:(NSString *)action device:(NSString *)device then:(void (^)(NSDictionary *))then;
- (BOOL)resetRemote;
@property(copy) dispatch_block_t lost;
- (void)startCreating:(BOOL)create resume:(BOOL)resume then:(void (^)(NSDictionary *))then;
- (void)access:(NSString *)action window:(NSWindow *)window then:(void (^)(BOOL))then;
- (void)archive:(NSString *)action path:(NSString *)path then:(void (^)(BOOL))then;
- (BOOL)restorePending;
- (void)finishRestore:(void (^)(BOOL))then;
- (void)stop:(dispatch_block_t)finished;
- (void)answer:(NSURLAuthenticationChallenge *)challenge completion:(TrustAnswer)completion;
@end
void checkManagedServer(LocalServer *server, void (^then)(NSDictionary *));

// Which OR3 server, and signing in to it. See server.m.
NSUserDefaults *preferences(void);
BOOL secure(NSURL *url);
BOOL local(NSURL *url);
/// The address as a web page would write its own origin, or nil for anything but https and this Mac.
NSString *originOf(NSURL *url);
/// The host, with its port when it has one, for sentences.
NSString *hostOf(NSString *origin);
/// {origin} or {problem} from what a person typed.
NSDictionary *cleanAddress(NSString *text);
/// Loopback origins that identify themselves as OR3, without changing the workspace.
void findLocalServers(NSArray<NSNumber *> *ports, void (^then)(NSArray *));
/// {origin, name, accounts, appSignIn, agents, old, relayUrl} or {origin, problem, movedTo}.
void checkServer(NSString *origin, void (^then)(NSDictionary *));
NSString *problemOf(NSError *error);
/// Signs in through the normal browser. `then` gets {code, verifier}, or nil and why not.
void signInWithBrowser(NSString *origin, NSWindow *window, void (^then)(NSDictionary *, NSString *));
void cancelSignIn(void);
BOOL matches(id text, NSString *pattern);
/// Reject ambiguous authorization requests and replies.
NSDictionary *queryOf(NSURL *url);
/// The requesting site (nil for local chats) keeps the verifier. The returned block cancels only this visit.
dispatch_block_t connectOpenRouter(NSString *challenge, NSString *state, NSString *clientID, NSString *site, NSWindow *window,
                                   void (^then)(NSString *, NSString *));

@protocol WorkspaceUI
- (void)workspaceShowAgents;
/// Opens one agent's `bird` picker or its name, to `rename` it.
- (void)workspaceShow:(NSString *)part of:(NSString *)bindingID;
/// {mode, theme}: names the page may choose from, already checked.
- (void)workspaceLook:(NSDictionary *)look;
- (void)workspaceSignIn;
- (dispatch_block_t)workspaceOpenRouter:(NSDictionary *)query then:(void (^)(NSString *))then;
- (void)workspaceFailed:(NSString *)problem;
- (void)workspacePainted;
@end

/// The person's own OR3 server in a web view of its own. It never gets the bridge the app's screens have.
@interface Workspace : NSObject
@property(readonly) NSString *origin;
@property(readonly) NSView *view;
@property(weak) id<WorkspaceUI> ui;
/// What the page is painted on, or nil until it shows.
@property(readonly) NSColor *colour;
/// `agents` puts the pipe to the agents on the page. `signIn` lets it start signing in through the browser.
- (instancetype)initWithOrigin:(NSString *)origin
                        script:(NSString *)script
                     connector:(Connector *)connector
                        agents:(BOOL)agents
                        signIn:(BOOL)signIn
                   localServer:(LocalServer *)localServer;
- (void)load:(NSString *)path;
/// Opens the page that finishes signing in and gives it this once.
- (void)finishSignIn:(NSDictionary *)handed;
@property(readonly) BOOL loaded;
/// The person is looking at this server's page right now.
- (BOOL)inFront;
- (void)online;
- (void)reload;
/// Posts a link offer as the signed-in person. NO means use the browser.
- (void)offer:(NSString *)offer then:(void (^)(BOOL))then;
@property(readonly) BOOL agents;
/// YES means the workspace owns feedback, including refusal or interruption.
/// Actively superseded requests also finish without a second notice.
- (void)openThread:(NSString *)threadId then:(void (^)(BOOL))then;
- (void)close;
/// Deletes what this server kept in the app.
- (void)forget:(dispatch_block_t)then;
+ (void)clearDataForOrigin:(NSString *)origin then:(dispatch_block_t)then;
@end

/// Where a download is written, and where it belongs. WebKit won't write over a file, and the one being replaced
/// stays until the new one is whole. nil when there is nowhere to write.
NSArray<NSURL *> *placesFor(NSURL *chosen);
/// NO when the file didn't end up where it belongs.
BOOL putInPlace(NSArray<NSURL *> *places, BOOL whole);

NSString *dataDirectory(void);
void or3_exit(void);
