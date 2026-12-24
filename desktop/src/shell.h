#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

typedef void (^Answer)(id, NSString *);
typedef void (^Event)(NSDictionary *);
typedef void (^Response)(NSDictionary *);

@class Connector;
@protocol ConnectorUI
- (void)status:(NSDictionary *)snapshot;
- (BOOL)ask:(NSDictionary *)prompt;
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
@end

NSString *dataDirectory(void);
void or3_exit(void);
