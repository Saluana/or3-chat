// Only compiled by the isolated shell-check build. No dynamic script or command input.
static void snapshot(void) {
    [shell.view takeSnapshotWithConfiguration:nil
                            completionHandler:^(NSImage *image, NSError *error) {
                                if (!image)
                                    return;
                                NSBitmapImageRep *bitmap =
                                    [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
                                NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG
                                                                   properties:@{}];
                                [png
                                    writeToFile:[dataDirectory() stringByAppendingPathComponent:@"screen.png"]
                                     atomically:YES];
                            }];
}

static void checkTick(NSTimer *timer, int ticks) {
    NSString *relay = NSProcessInfo.processInfo.environment[@"OR3_AGENT_RELAY_URL"];
    if (ticks == 6) {
        snapshot();
        [shell.view evaluateJavaScript:@"!!document.querySelector('.desktop-screen [data-chats]')"
                     completionHandler:^(id value, NSError *error) {
                         NSLog(@"CHECK screen %@", value);
                     }];
    }
    if ((ticks == 6 || ticks == 8) && shell.connector.ready)
        [shell toggle:nil];
    if (ticks == 7)
        NSLog(@"CHECK paused %@", shell.state.title);
    if (ticks == 10 && relay)
        [shell.view evaluateJavaScript:@"window.checkThreadId"
                     completionHandler:^(id value, NSError *error) {
                         [shell openThread:value];
                     }];
    if (ticks == 12)
        [shell link:nil];
    if (ticks == 14) {
        [shell.view evaluateJavaScript:@"location.hash"
                     completionHandler:^(id value, NSError *error) {
                         NSLog(@"CHECK link %@", value);
                     }];
        if (relay)
            [shell.view callAsyncJavaScript:@"return await window.checkLink(relay)"
                                  arguments:@{@"relay" : relay}
                                    inFrame:nil
                             inContentWorld:WKContentWorld.pageWorld
                          completionHandler:^(id value, NSError *error) {
                              NSLog(@"CHECK offer %@", error ? @"failed" : value);
                          }];
    }
    if (ticks == 8 || ticks % 120 == 30)
        [shell.view.window performClose:nil];
    if (ticks == 10 || ticks % 120 == 32)
        or3_open();
    if (ticks % 120 == 42)
        [shell sleep:nil];
    if (ticks % 120 == 46)
        [shell wake:nil];
    if (ticks % 5 == 0 || ticks == 9 || ticks == 11) {
        NSLog(@"CHECK tick %d ready %d visible %d tray %@ awake %d", ticks, shell.connector.ready,
              shell.view.window.visible, shell.state.title, shell.activity != nil);
        [shell.view evaluateJavaScript:@"window.checkResult || 'not started'"
                     completionHandler:^(id obj, NSError *error) {
                         NSLog(@"CHECK result %@ %@", obj, error.localizedDescription ?: @"");
                     }];
    }
    if (ticks >= MAX(15, [NSProcessInfo.processInfo.environment[@"OR3_TEST_SECONDS"] intValue])) {
        [timer invalidate];
        [shell quit:nil];
    }
}

static void runCheck(void) {
    NSString *path = [NSBundle.mainBundle pathForResource:@"check" ofType:@"js"];
    NSString *script = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
    [shell.view.configuration.userContentController
        addUserScript:[[WKUserScript alloc] initWithSource:script
                                             injectionTime:WKUserScriptInjectionTimeAtDocumentEnd
                                          forMainFrameOnly:YES]];
    __block int ticks = 0;
    [NSTimer scheduledTimerWithTimeInterval:1
                                    repeats:YES
                                      block:^(NSTimer *timer) {
                                          checkTick(timer, ++ticks);
                                      }];
}
