// Only compiled by the isolated shell-check build. No dynamic script or command input.
#import <dlfcn.h>
/// The whole window with both views, as macOS draws it. An app may always look at its own.
static BOOL picture(void) {
    CGImageRef (*take)(CGRect, uint32_t, uint32_t, uint32_t) = dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
    CGImageRef image = take ? take(CGRectNull, 1 << 3, (uint32_t)shell.view.window.windowNumber, 1) : NULL;
    if (!image)
        return NO;
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:image];
    CGImageRelease(image);
    return [[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}]
        writeToFile:[dataDirectory() stringByAppendingPathComponent:@"window.png"] atomically:YES];
}
static void snapshot(void) {
    WKWebView *view = shell.view.hidden ? [shell.workspace valueForKey:@"web"] : shell.view;
    [view takeSnapshotWithConfiguration:nil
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

/// Where the window is, and whether the page starts below a title bar of its own colour that can be read.
static void checkWindow(int ticks) {
    NSWindow *window = shell.view.window;
    if (ticks == 1)
        NSLog(@"CHECK window %@", NSStringFromRect(window.frame));
    if (ticks == 3)
        [window setFrame:NSMakeRect(80, 120, 1000, 700) display:YES];
    NSArray *pages = @[ @"#fafafa", @"#101418", @"" ];
    // WebKit takes its time to paint while the screen is locked.
    if (ticks == 15 || ticks == 17) {
        BOOL dark = ticks == 17;
        NSColor *page = [shell.view.underPageBackgroundColor colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
        BOOL same = fabs(window.backgroundColor.redComponent - page.redComponent) < .01 &&
                    [window.appearance.name isEqual:dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua];
        BOOL follows = [shell.view.effectiveAppearance.name isEqual:NSApp.effectiveAppearance.name];
        BOOL below = NSHeight(shell.view.frame) == NSHeight(window.contentLayoutRect);
        NSLog(@"CHECK title bar %@ %@", dark ? @"dark" : @"light",
              !same ? @"another colour" : !follows ? @"changes the page" : !below ? @"covers the page" : @"ok");
    }
    if (ticks >= 13 && ticks <= 17 && ticks % 2)
        [shell.view callAsyncJavaScript:@"document.documentElement.style.background=document.body.style.background=colour"
                              arguments:@{@"colour" : pages[(ticks - 13) / 2]}
                                inFrame:nil
                         inContentWorld:WKContentWorld.pageWorld
                      completionHandler:nil];
}
static void checkTick(NSTimer *timer, int ticks) {
    checkWindow(ticks);
    NSString *relay = NSProcessInfo.processInfo.environment[@"OR3_AGENT_RELAY_URL"];
    if (ticks == 6) {
        snapshot();
        [shell.view evaluateJavaScript:@"!!document.querySelector('[data-sign-in]')"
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
    if (ticks == 16 && !relay)
        [NSApp.mainMenu.itemArray.firstObject.submenu performActionForItemAtIndex:2];
    if (ticks == 18 && !relay)
        [shell.view evaluateJavaScript:@"location.search"
                     completionHandler:^(id value, NSError *error) {
                         NSLog(@"CHECK settings %@", value);
                     }];
    if (ticks == 14) {
        [shell.view evaluateJavaScript:@"location.search"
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

static void answer(NSString *text) {
    [text writeToFile:[dataDirectory() stringByAppendingPathComponent:@"result"]
           atomically:YES
             encoding:NSUTF8StringEncoding
                error:nil];
}
/// Two real dialogs, asked and withdrawn from the main queue, as the connector does it.
static void dialogs(void) {
    dispatch_queue_t queue = dispatch_get_main_queue();
    NSMutableArray *said = [NSMutableArray new];
    void (^look)(double, NSString *) = ^(double after, NSString *question) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, after * NSEC_PER_SEC), queue, ^{
            NSAlert *alert = shell.dialogs.firstObject.alert;
            [said addObject:alert && NSApp.modalWindow == alert.window ? alert.messageText : @"nothing"];
            [shell withdraw:question];
        });
    };
    dispatch_async(queue, ^{
        for (NSString *name in @[ @"one", @"two", @"three" ])
            [shell dialog:@{@"id" : name, @"title" : name, @"message" : @"A check", @"cancel" : @"No", @"confirm" : @"Yes"}
                     then:^(BOOL yes) {
                         [said addObject:[name stringByAppendingString:yes ? @" yes" : @" no"]];
                         if (said.count == 5)
                             answer([said componentsJoinedByString:@","]);
                     }];
        // Never shown.
        [shell withdraw:@"three"];
    });
    look(1, @"one");
    look(2, @"two");
}
/// What macOS sends every app when someone logs out.
static void logOut(BOOL working) {
    shell.snapshot = @{@"running" : working ? @[ @{} ] : @[]};
    NSAppleEventDescriptor *event = [NSAppleEventDescriptor
        appleEventWithEventClass:kCoreEventClass
                         eventID:kAEQuitApplication
                targetDescriptor:[NSAppleEventDescriptor descriptorWithProcessIdentifier:getpid()]
                        returnID:kAutoGenerateReturnID
                   transactionID:kAnyTransactionID];
    [event setAttributeDescriptor:[NSAppleEventDescriptor descriptorWithEnumCode:kAEReallyLogOut]
                       forKeyword:kAEQuitReason];
    [event sendEventWithOptions:NSAppleEventSendNoReply timeout:5 error:nil];
}

// A single command at a time, in the check app's private temporary directory.
// Pass the step as data. The only script we run is part of the signed bundle.
static void linkTick(NSTimer *timer, int ticks) {
    NSString *path = [dataDirectory() stringByAppendingPathComponent:@"step"];
    NSString *step = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
    if (step)
        [NSFileManager.defaultManager removeItemAtPath:path error:nil];
    if (ticks >= 3000 || [step isEqual:@"quit"]) {
        [timer invalidate];
        [shell quit:nil];
    } else if ([step isEqual:@"menu"]) {
        NSMenu *menu = shell.tray.menu;
        NSInteger index = [menu indexOfItemWithTitle:@"Link your device"];
        if (index >= 0)
            [menu performActionForItemAtIndex:index];
    } else if ([step hasPrefix:@"view "]) {
        NSMenu *menu = [NSApp.mainMenu itemWithTitle:@"View"].submenu;
        [menu update];
        NSInteger index = [menu indexOfItemWithTitle:[step substringFromIndex:5]];
        BOOL on = index >= 0 && [menu itemAtIndex:index].enabled;
        if (on)
            [menu performActionForItemAtIndex:index];
        [index < 0 ? @"missing" : on ? @"ok" : @"off" writeToFile:[dataDirectory() stringByAppendingPathComponent:@"result"]
                                                       atomically:YES encoding:NSUTF8StringEncoding error:nil];
    } else if ([step isEqual:@"dialogs"]) {
        dialogs();
    } else if ([step hasPrefix:@"log out"]) {
        logOut([step hasSuffix:@"working"]);
    } else if ([step isEqual:@"snapshot"]) {
        snapshot();
    } else if ([step isEqual:@"picture"]) {
        [picture() ? @"ok" : @"failed" writeToFile:[dataDirectory() stringByAppendingPathComponent:@"result"]
                                        atomically:YES encoding:NSUTF8StringEncoding error:nil];
    } else if ([step isEqual:@"beside"]) {
        [shell.backdrop mouseDown:NSApp.currentEvent];
    } else if ([step isEqual:@"show"]) {
        [shell show:nil];
    } else if ([step isEqual:@"notice-chat"]) {
        [shell openThread:@"notification-chat"];
    } else if ([step isEqual:@"hide-workspace"]) {
        shell.workspace.view.hidden = YES;
    } else if ([step isEqual:@"cancel-openrouter"]) {
        for (NSView *view in shell.workspace.view.subviews) {
            if ([view isKindOfClass:NSButton.class] && [((NSButton *)view).title isEqual:@"Cancel OpenRouter sign-in"]) {
                [(NSButton *)view performClick:nil];
                answer(@"cancelled");
                return;
            }
        }
        answer(@"missing");
    } else if ([step isEqual:@"where"]) {
        // Which of the two views is on screen, or both, the title above it, and the menu entries that depend on it.
        NSString *where = [NSString stringWithFormat:@"%@|%@|%@", shell.view.hidden ? @"workspace" : shell.panel ? @"panel" : @"agents",
                                                     shell.view.window.title, shell.linkItem.hidden ? @"" : @"link"];
        [where writeToFile:[dataDirectory() stringByAppendingPathComponent:@"result"]
                atomically:YES
                  encoding:NSUTF8StringEncoding
                     error:nil];
    } else if (step) {
        // `page …` runs the server page's own check function. Everything else is for the app's screens.
        BOOL page = [step hasPrefix:@"page "];
        WKWebView *view = page ? [shell.workspace valueForKey:@"web"] : shell.view;
        if (!view) {
            [@"failed" writeToFile:[dataDirectory() stringByAppendingPathComponent:@"result"]
                        atomically:YES
                          encoding:NSUTF8StringEncoding
                             error:nil];
            return;
        }
        if (page) {
            step = [step substringFromIndex:5];
            // A real server's page has no check of its own, so it gets the bundled one.
            NSString *script = [NSBundle.mainBundle pathForResource:@"check-workspace" ofType:@"js"];
            [view evaluateJavaScript:[NSString stringWithContentsOfFile:script encoding:NSUTF8StringEncoding error:nil]
                   completionHandler:nil];
        }
        [view callAsyncJavaScript:@"return await window.checkMac?.(step) || 'pending'"
                              arguments:@{@"step" : step}
                                inFrame:nil
                         inContentWorld:WKContentWorld.pageWorld
                      completionHandler:^(id value, NSError *error) {
                          NSString *result = !error && [value isKindOfClass:NSString.class] ? value : @"failed";
                          [result writeToFile:[dataDirectory() stringByAppendingPathComponent:@"result"]
                                  atomically:YES encoding:NSUTF8StringEncoding error:nil];
                      }];
    }
}

static void runCheck(void) {
    BOOL link = [NSProcessInfo.processInfo.environment[@"OR3_CHECK_LINK"] isEqual:@"1"];
    NSString *path = [NSBundle.mainBundle pathForResource:link ? @"check-link" : @"check" ofType:@"js"];
    NSString *script = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
    [shell.view.configuration.userContentController
        addUserScript:[[WKUserScript alloc] initWithSource:script
                                             injectionTime:WKUserScriptInjectionTimeAtDocumentEnd
                                          forMainFrameOnly:YES]];
    __block int ticks = 0;
    [NSTimer scheduledTimerWithTimeInterval:link ? 0.1 : 1
                                    repeats:YES
                                      block:^(NSTimer *timer) {
                                          if (link)
                                              linkTick(timer, ++ticks);
                                          else
                                              checkTick(timer, ++ticks);
                                      }];
}
