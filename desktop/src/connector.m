#import "shell.h"
#import <sys/socket.h>
#import <sys/stat.h>
#import <sys/un.h>

static const NSUInteger maxLine = 48 * 1024 * 1024;
static NSString *const offline = @"Can't reach the connector.";
static dispatch_queue_t mainQueue(void) { return dispatch_get_main_queue(); }
static void later(double seconds, dispatch_block_t fn) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, seconds * NSEC_PER_SEC), mainQueue(), fn);
}

// A temporary, private alias keeps long data paths out of sockaddr_un.
// Check both the user and the process on the live socket before giving it the key.
static int connectPeer(NSString *name, pid_t pid) {
    NSString *dir = dataDirectory();
    NSString *path = [dir stringByAppendingPathComponent:name];
    struct stat st;
    if (lstat(dir.fileSystemRepresentation, &st) || !S_ISDIR(st.st_mode) || st.st_uid != geteuid() ||
        (st.st_mode & 077))
        return -1;
    if (lstat(path.fileSystemRepresentation, &st) || !S_ISSOCK(st.st_mode) || st.st_uid != geteuid() ||
        (st.st_mode & 0777) != 0600)
        return -1;
    char alias[] = "/private/tmp/or3.XXXXXX";
    if (!mkdtemp(alias))
        return -1;
    NSString *link = [@(alias) stringByAppendingPathComponent:@"dir"];
    if (symlink(dir.fileSystemRepresentation, link.fileSystemRepresentation)) {
        rmdir(alias);
        return -1;
    }
    struct sockaddr_un address = {.sun_family = AF_UNIX};
    strlcpy(address.sun_path, [link stringByAppendingPathComponent:name].fileSystemRepresentation,
            sizeof(address.sun_path));
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    uid_t uid;
    gid_t gid;
    pid_t peer;
    socklen_t length = sizeof(peer);
    if (fd >= 0 &&
        (connect(fd, (struct sockaddr *)&address, sizeof(address)) || getpeereid(fd, &uid, &gid) ||
         uid != geteuid() || getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer, &length) || peer != pid)) {
        close(fd);
        fd = -1;
    }
    unlink(link.fileSystemRepresentation);
    rmdir(alias);
    if (fd >= 0) {
        fcntl(fd, F_SETFD, FD_CLOEXEC);
        int one = 1;
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
    }
    return fd;
}

@implementation Connector {
    NSTask *_task;
    NSPipe *_parent;
    NSFileHandle *_peer;
    dispatch_queue_t _writes;
    NSMutableDictionary<NSNumber *, Response> *_pending;
    NSMutableDictionary<NSNumber *, Event> *_events;
    NSMutableDictionary<NSNumber *, NSNumber *> *_window;
    NSMutableArray<NSNumber *> *_order;
    NSMutableDictionary<NSNumber *, void (^)(BOOL)> *_waiting;
    NSMutableDictionary<NSNumber *, PipeEvent> *_pipes;
    NSDictionary *_relay;
    NSString *_question;
    NSDictionary *_terminal;
    NSUInteger _sequence, _crashes, _generation;
    BOOL _stopping, _prompting, _refreshing, _changed;
    Answer _takeover;
}
@synthesize ready = _ready;

- (instancetype)init {
    if ((self = [super init])) {
        _writes = dispatch_queue_create("net.or3.socket", DISPATCH_QUEUE_SERIAL);
        _pending = [NSMutableDictionary new];
        _events = [NSMutableDictionary new];
        _window = [NSMutableDictionary new];
        _order = [NSMutableArray new];
        _waiting = [NSMutableDictionary new];
        _pipes = [NSMutableDictionary new];
    }
    return self;
}
- (void)start {
    if (_stopping || _task || _terminal)
        return;
    NSUInteger generation = ++_generation;
    NSString *root = NSBundle.mainBundle.resourcePath;
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:[root stringByAppendingPathComponent:@"bin/node"]];
    task.arguments = @[ [root stringByAppendingPathComponent:@"connector/dist/cli.js"], @"desktop" ];
    NSMutableDictionary *env = [NSMutableDictionary new];
    for (NSString *key in @[
             @"HOME", @"PATH", @"LANG", @"USER", @"LOGNAME", @"TMPDIR", @"SHELL", @"ZDOTDIR", @"CODEX_HOME",
             @"HERMES_HOME", @"OPENCLAW_HOME", @"XDG_CONFIG_HOME", @"HTTPS_PROXY", @"NO_PROXY",
             @"OR3_AGENT_RELAY_URL"
         ]) {
        env[key] = NSProcessInfo.processInfo.environment[key];
    }
    env[@"OR3_AGENT_DATA_DIR"] = dataDirectory();
    task.environment = env;
    task.currentDirectoryURL = [NSURL fileURLWithPath:root];
    task.standardInput = _parent = [NSPipe pipe];
    NSPipe *output = [NSPipe pipe];
    task.standardOutput = output;
#ifndef OR3_CHECK
    task.standardError = NSFileHandle.fileHandleWithNullDevice;
#endif
    task.terminationHandler = ^(NSTask *done) {
#ifdef OR3_CHECK
        NSLog(@"CHECK connector exit %d", done.terminationStatus);
#endif
        dispatch_async(mainQueue(), ^{
            if (self->_task == done)
                [self lost];
        });
    };
    _task = task;
    if (![task launchAndReturnError:nil]) {
        [self lost];
        return;
    }
    unsigned char bytes[32];
    arc4random_buf(bytes, sizeof(bytes));
    NSMutableString *key = [NSMutableString new];
    for (int i = 0; i < 32; i++)
        [key appendFormat:@"%02x", bytes[i]];
    [_parent.fileHandleForWriting
        writeData:[[key stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding]
            error:nil];
    later(60, ^{
        if (generation == self->_generation && !self.ready && !self->_terminal)
            [self terminate];
    });
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char buffer[4096];
        ssize_t got = read(output.fileHandleForReading.fileDescriptor, buffer, sizeof(buffer));
        if (got <= 0)
            return;
        NSData *data = [NSData dataWithBytes:buffer length:got];
        NSString *line = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        if (![line isEqual:@"ready\n"]) {
            NSDictionary *prompt = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            if ([prompt isKindOfClass:NSDictionary.class] && [prompt[@"kind"] isEqual:@"take_over"]) {
                dispatch_async(mainQueue(), ^{
                    if (generation != self->_generation || self->_stopping)
                        return;
                    self->_terminal = prompt;
                    if (self->_takeover) {
                        self->_takeover(nil, offline);
                        self->_takeover = nil;
                    }
                    [self flush];
                });
            }
            return;
        }
        int fd = connectPeer(@"desktop.sock", task.processIdentifier);
#ifdef OR3_CHECK
        NSLog(@"CHECK peer %d", fd);
#endif
        dispatch_async(mainQueue(), ^{
            if (self->_task != task || self->_stopping) {
                if (fd >= 0)
                    close(fd);
                return;
            }
            if (fd < 0) {
                [self terminate];
                return;
            }
            self->_peer = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];
            [self write:@{@"type" : @"hello", @"version" : @1, @"key" : key}];
            [self read:self->_peer];
        });
    });
}
- (void)read:(NSFileHandle *)peer {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSMutableData *line = [NSMutableData new];
        while (true)
            @autoreleasepool {
                char buffer[65536];
                ssize_t got = read(peer.fileDescriptor, buffer, sizeof(buffer));
                if (got < 0 && errno == EINTR)
                    continue;
                if (got <= 0)
                    break;
                const char *start = buffer, *end = start + got;
                while (start < end) {
                    const char *nl = memchr(start, '\n', end - start);
                    [line appendBytes:start length:(nl ?: end) - start];
                    if (line.length > maxLine)
                        goto disconnected;
                    if (!nl)
                        break;
                    NSDictionary *frame = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
                    if (![frame isKindOfClass:NSDictionary.class])
                        goto disconnected;
                    dispatch_async(mainQueue(), ^{
                        if (self->_peer == peer)
                            [self receive:frame];
                    });
                    line.length = 0;
                    start = nl + 1;
                }
            }
    disconnected:
        dispatch_async(mainQueue(), ^{
            if (self->_peer == peer)
                [self terminate];
        });
    });
}
- (void)write:(NSDictionary *)frame {
    NSFileHandle *peer = _peer;
    if (!peer)
        return;
    dispatch_async(_writes, ^{
        BOOL valid = [NSJSONSerialization isValidJSONObject:frame];
        NSMutableData *line = valid ? [[NSJSONSerialization dataWithJSONObject:frame options:0 error:nil] mutableCopy] : nil;
        if (!line || line.length >= maxLine) {
            dispatch_async(mainQueue(), ^{
                [self refuse:frame[@"id"]];
            });
            return;
        }
        [line appendBytes:"\n" length:1];
        if (![peer writeData:line error:nil])
            dispatch_async(mainQueue(), ^{
                if (self->_peer == peer)
                    [self terminate];
            });
    });
}
/// This one can't be sent, such as text with half an emoji. Everything else carries on.
- (void)refuse:(NSNumber *)n {
    if (!n)
        return;
    Response reply = _pending[n];
    PipeEvent event = _pipes[n];
    [_pending removeObjectForKey:n];
    [self closePipe:n];
    if (reply)
        reply(@{@"status" : @400});
    if (event)
        event(nil, @"lost");
}
- (void)flush {
    for (NSNumber *identifier in _order.copy) {
        void (^run)(BOOL) = _waiting[identifier];
        [_waiting removeObjectForKey:identifier];
        if (run)
            run(NO);
    }
    [_order removeAllObjects];
}
- (void)receive:(NSDictionary *)frame {
    if (!_ready) {
        if (![frame[@"type"] isEqual:@"hello"] || ![frame[@"version"] isEqual:@1]) {
            [self terminate];
            return;
        }
        _ready = YES;
        __weak Connector *weak = self;
        _events[@0] = ^(NSDictionary *item) {
            Connector *self = weak;
            if (!item) {
                [self terminate];
                return;
            }
            NSString *type = item[@"type"];
            if ([item[@"what"] isEqual:@"prompts"])
                [self prompts];
            if ([type isEqual:@"ready"] || [type isEqual:@"reset"] || [type isEqual:@"deleted"] || [@[
                    @"turn.state", @"approval.request", @"question.prompt", @"approval.resolved",
                    @"question.resolved", @"connection.status", @"message.complete"
                ] containsObject:item[@"event"][@"type"]] ||
                [item[@"what"] isEqual:@"link"])
                [self refresh];
        };
        if (_relay)
            [self write:_relay];
        [self write:@{@"type" : @"subscribe", @"from" : @"shell", @"id" : @0}];
        if (_takeover) {
            _takeover(@{@"status" : @200, @"body" : @{}}, nil);
            _takeover = nil;
        }
        [self flush];
        [_ui online];
        NSUInteger generation = _generation;
        later(60, ^{
            if (generation == self->_generation && self.ready)
                self->_crashes = 0;
        });
        return;
    }
    NSNumber *n = frame[@"id"];
    if (!n)
        return;
    if ([frame[@"type"] hasPrefix:@"pipe."]) {
        PipeEvent event = _pipes[n];
        BOOL data = [frame[@"type"] isEqual:@"pipe.data"];
        if (!data)
            [_pipes removeObjectForKey:n];
        if (event)
            event(data ? frame[@"data"] : nil, data ? nil : frame[@"reason"] ?: @"lost");
    } else if ([frame[@"type"] isEqual:@"response"]) {
        Response reply = _pending[n];
        [_pending removeObjectForKey:n];
        if (reply)
            reply(frame);
    } else if (_events[n]) {
        Event event = _events[n];
        if (!frame[@"item"])
            [_events removeObjectForKey:n];
        event(frame[@"item"]);
    }
}
/// `then` always runs, with nil when the connector couldn't do it.
- (void)shell:(NSString *)method path:(NSString *)path body:(NSDictionary *)body then:(Response)then {
    if (!_ready) {
        then(nil);
        return;
    }
    NSNumber *n = @(++_sequence);
    _pending[n] = ^(NSDictionary *frame) {
        then([frame[@"status"] isEqual:@200] ? frame[@"body"] : nil);
    };
    [self write:@{
        @"type" : @"request",
        @"from" : @"shell",
        @"method" : method,
        @"path" : path,
        @"body" : body,
        @"id" : n
    }];
}
- (void)refresh {
    if (!_ready)
        return;
    if (_refreshing) {
        _changed = YES;
        return;
    }
    _refreshing = YES;
    [self shell:@"GET"
           path:@"/api/desktop/status"
           body:@{}
           then:^(NSDictionary *body) {
               self->_refreshing = NO;
               if (body)
                   [self.ui status:body];
               if (self->_changed) {
                   self->_changed = NO;
                   [self refresh];
               }
           }];
}
- (void)pause:(BOOL)paused {
    [self shell:@"PATCH"
           path:@"/api/desktop/status"
           body:@{@"paused" : @(paused)}
           then:^(NSDictionary *body) {
               if (body)
                   [self.ui status:body];
           }];
}
- (void)relay:(NSString *)url of:(NSString *)server {
    NSMutableDictionary *frame = [@{@"type" : @"relay"} mutableCopy];
    frame[@"url"] = url;
    frame[@"server"] = server;
    if ([frame isEqual:_relay])
        return;
    _relay = frame;
    if (_ready)
        [self write:_relay];
}
- (void)devices:(void (^)(NSArray *))then {
    if (!_ready) {
        then(nil);
        return;
    }
    NSNumber *n = @(++_sequence);
    _pending[n] = ^(NSDictionary *frame) {
        NSArray *devices = [frame[@"status"] isEqual:@200] ? frame[@"body"][@"devices"] : nil;
        then([devices isKindOfClass:NSArray.class] ? devices : nil);
    };
    [self write:@{
        @"type" : @"request",
        @"from" : @"shell",
        @"method" : @"GET",
        @"path" : @"/api/devices",
        @"body" : @{},
        @"id" : n
    }];
}
- (void)chatPipe:(NSString *)threadId origin:(NSString *)origin then:(void (^)(NSNumber *))then {
    [self shell:@"GET"
           path:@"/api/desktop/chat-pipe"
           body:@{@"origin" : origin, @"threadId" : threadId}
           then:^(NSDictionary *body) {
               NSNumber *pipe = body[@"pipe"];
               then([pipe isKindOfClass:NSNumber.class] ? pipe : nil);
           }];
}
- (NSNumber *)openPipe:(NSString *)origin event:(PipeEvent)event {
    if (!_ready)
        return nil;
    NSNumber *n = @(++_sequence);
    _pipes[n] = event;
    [self write:@{@"type" : @"pipe.open", @"id" : n, @"origin" : origin}];
    return n;
}
- (BOOL)pipe:(NSNumber *)pipe send:(NSString *)data {
    if (!_pipes[pipe])
        return NO;
    [self write:@{@"type" : @"pipe.data", @"id" : pipe, @"data" : data}];
    return YES;
}
- (void)closePipe:(NSNumber *)pipe {
    if (!_pipes[pipe])
        return;
    [_pipes removeObjectForKey:pipe];
    [self write:@{@"type" : @"pipe.close", @"id" : pipe, @"reason" : @"closed"}];
}
- (void)prompts {
    if (_question) {
        // Answered elsewhere, out of time, or the page that asked is gone.
        NSString *question = _question;
        [self shell:@"GET"
               path:@"/api/prompts"
               body:@{}
               then:^(NSDictionary *body) {
                   if (body && [self->_question isEqual:question] &&
                       ![[body[@"prompts"] valueForKey:@"id"] containsObject:question])
                       [self.ui withdraw:question];
               }];
        return;
    }
    if (_prompting)
        return;
    _prompting = YES;
    [self shell:@"GET"
           path:@"/api/prompts"
           body:@{}
           then:^(NSDictionary *body) {
               NSDictionary *prompt = [body[@"prompts"] firstObject];
               if (!prompt) {
                   self->_prompting = NO;
                   return;
               }
#ifdef OR3_CHECK
               // Keep servicing the window while the driver compares the two screens.
               if ([prompt[@"kind"] isEqual:@"allow_device"] &&
                   [NSProcessInfo.processInfo.environment[@"OR3_CHECK_ALLOW_DEVICE"] isEqual:@"1"] &&
                   ![NSFileManager.defaultManager fileExistsAtPath:[dataDirectory() stringByAppendingPathComponent:@"allow"]]) {
                   self->_prompting = NO;
                   later(0.1, ^{ [self prompts]; });
                   return;
               }
#endif
               NSUInteger generation = self->_generation;
               self->_question = prompt[@"id"];
               [self.ui ask:prompt
                       then:^(BOOL yes) {
                           if (generation != self->_generation)
                               return;
                           self->_question = nil;
                           if (!self.ready)
                               return;
                           self->_prompting = NO;
                           [self shell:@"POST"
                                  path:[NSString stringWithFormat:@"/api/prompts/%@/answer", prompt[@"id"]]
                                  body:@{
                                      @"allow" : @(yes)
                                  }
                                  then:^(NSDictionary *result){
                                  }];
                           [self prompts];
                       }];
           }];
}
- (void)power:(NSString *)state {
    if (!_ready)
        return;
    [self write:@{@"type" : @"power", @"state" : state}];
    if ([state isEqual:@"sleeping"]) {
        // Let the write reach the socket before returning to NSWorkspace. Never hold up lid sleep.
        dispatch_semaphore_t sent = dispatch_semaphore_create(0);
        dispatch_async(_writes, ^{
            dispatch_semaphore_signal(sent);
        });
        dispatch_semaphore_wait(sent, dispatch_time(DISPATCH_TIME_NOW, 150 * NSEC_PER_MSEC));
    }
}
- (void)takeOver:(Answer)reply {
    if (_takeover || _prompting) {
        reply(nil, offline);
        return;
    }
    _prompting = YES;
    [_ui ask:_terminal
        then:^(BOOL allow) {
            self->_prompting = NO;
            if (allow && self->_terminal)
                [self takeOverNow:reply];
            else
                reply(@{@"status" : @409, @"body" : @{@"code" : @"terminal_running"}}, nil);
        }];
}
- (void)takeOverNow:(Answer)reply {
    pid_t pid = [_terminal[@"id"] intValue];
    int fd = pid > 1 ? connectPeer(@"open.sock", pid) : -1;
    if (fd < 0 || kill(pid, SIGTERM)) {
        if (fd >= 0)
            close(fd);
        _terminal = nil;
        reply(nil, offline);
        [self start];
        return;
    }
    close(fd);
    _terminal = nil;
    _takeover = reply;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
        for (int i = 0; i < 150 && kill(pid, 0) == 0; i++)
            usleep(100000);
        dispatch_async(mainQueue(), ^{
            [self start];
        });
    });
}
- (void)window:(NSDictionary *)m reply:(Answer)reply event:(Event)event {
    NSNumber *identifier = m[@"id"];
    if (![identifier isKindOfClass:NSNumber.class]) {
        reply(nil, offline);
        return;
    }
    if (_terminal) {
        if ([m[@"method"] isEqual:@"POST"] && [m[@"path"] isEqual:@"/api/desktop/take-over"] && !event)
            [self takeOver:reply];
        else if (event)
            reply(nil, offline);
        else
            reply(@{@"status" : @409, @"body" : @{@"code" : @"terminal_running"}}, nil);
        return;
    }
    if ([m[@"cancel"] isEqual:@YES]) {
        [self cancel:identifier];
        reply(nil, nil);
        return;
    }
    if (!_ready) {
        if (!_task || _waiting.count >= 64 || _waiting[identifier]) {
            reply(nil, offline);
            return;
        }
        __weak Connector *weak = self;
        [_order addObject:identifier];
        _waiting[identifier] = ^(BOOL cancelled) {
            if (cancelled)
                reply(nil, offline);
            else
                [weak window:m reply:reply event:event];
        };
        return;
    }
    if (_window[identifier] || _window.count >= 128) {
        reply(nil, offline);
        return;
    }
    NSNumber *n = @(++_sequence);
    NSMutableDictionary *frame =
        [@{@"from" : @"window", @"type" : event ? @"subscribe" : @"request", @"id" : n} mutableCopy];
    NSMutableDictionary *entries = _window;
    if (event) {
        NSNumber *after = m[@"after"];
        if (after &&
            (![after isKindOfClass:NSNumber.class] ||
             CFGetTypeID((__bridge CFTypeRef)after) == CFBooleanGetTypeID() || after.doubleValue < 0 ||
             after.doubleValue > 9007199254740991. || after.doubleValue != after.longLongValue)) {
            reply(nil, offline);
            return;
        }
        frame[@"after"] = after;
        _events[n] = ^(NSDictionary *item) {
            if (!item)
                [entries removeObjectForKey:identifier];
            event(item);
        };
    } else {
        NSString *path = m[@"path"];
        if (![path isKindOfClass:NSString.class] || path.length > 2048 || ![path hasPrefix:@"/api/"] ||
            [path containsString:@"//"] || [path containsString:@".."] ||
            [path rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location != NSNotFound ||
            ![path rangeOfString:@"^/api/[a-zA-Z0-9_./:@-]*(\\?[a-zA-Z0-9_~.%&=+!*'()-]*)?$"
                         options:NSRegularExpressionSearch]
                 .length ||
            ![@[ @"GET", @"POST", @"PATCH", @"DELETE" ] containsObject:m[@"method"]]) {
            reply(@{@"status" : @400, @"body" : @{}}, nil);
            return;
        }
        frame[@"method"] = m[@"method"];
        frame[@"path"] = path;
        frame[@"body"] = m[@"body"];
        _pending[n] = ^(NSDictionary *response) {
            [entries removeObjectForKey:identifier];
            if (!response)
                reply(nil, offline);
            else
                reply(@{@"status" : response[@"status"], @"body" : response[@"body"] ?: NSNull.null}, nil);
        };
    }
    _window[identifier] = n;
    [self write:frame];
    if (event)
        reply(nil, nil);
}
- (void)cancel:(NSNumber *)identifier {
    void (^queued)(BOOL) = _waiting[identifier];
    if (queued) {
        [_order removeObject:identifier];
        [_waiting removeObjectForKey:identifier];
        queued(YES);
        return;
    }
    NSNumber *n = _window[identifier];
    if (!n)
        return;
    [self write:@{@"type" : _events[n] ? @"unsubscribe" : @"abandon", @"id" : n}];
    [_events removeObjectForKey:n];
    Response reply = _pending[n];
    [_pending removeObjectForKey:n];
    [_window removeObjectForKey:identifier];
    if (reply)
        reply(nil);
}
- (void)resetWindow {
    for (NSNumber *queued in _order.copy)
        [self cancel:queued];
    for (NSNumber *identifier in _window.allKeys)
        [self cancel:identifier];
}
- (void)terminate {
    NSTask *task = _task;
    if (!task.running)
        return;
    [_parent.fileHandleForWriting closeFile];
    later(5, ^{
        if (task.running) {
#ifdef OR3_CHECK
            NSLog(@"CHECK forced stop");
#endif
            [task terminate];
        }
    });
    later(10, ^{
        if (task.running)
            kill(task.processIdentifier, SIGKILL);
    });
}
- (void)stop {
    _stopping = YES;
    if (_task)
        [self terminate];
    else
        [_ui stopped];
}
- (void)lost {
    _task = nil;
    _ready = NO;
    _prompting = _refreshing = _changed = NO;
    if (_question) {
        NSString *question = _question;
        _question = nil;
        [_ui withdraw:question];
    }
    NSArray<PipeEvent> *pipes = _pipes.allValues;
    [_pipes removeAllObjects];
    for (PipeEvent event in pipes)
        event(nil, @"lost");
    if (_peer)
        shutdown(_peer.fileDescriptor, SHUT_RDWR);
    _peer = nil;
    _parent = nil;
    for (Response reply in _pending.allValues)
        reply(nil);
    [_pending removeAllObjects];
    [_events removeObjectForKey:@0];
    for (Event event in _events.allValues)
        event(nil);
    [_events removeAllObjects];
    [_window removeAllObjects];
    [_ui offline];
    if (_stopping) {
        [_ui stopped];
        return;
    }
    if (_terminal)
        return;
    // A terminal-owner report can arrive just after the child exits.
    later(0.15, ^{
        if (self->_terminal || self->_stopping || self->_task)
            return;
        if (++self->_crashes >= 3) {
            [self flush];
            if (self->_takeover) {
                self->_takeover(nil, offline);
                self->_takeover = nil;
            }
            [self.ui ask:@{
                @"title" : @"OR3 couldn't keep the agents connected.",
                @"message" : @"Your chats are still here.",
                @"confirm" : @"Try again",
                @"cancel" : @"Cancel"
            }
                    then:^(BOOL again) {
                        if (!again)
                            return;
                        self->_crashes = 0;
                        [self start];
                    }];
            return;
        }
        later(self->_crashes, ^{
            [self start];
        });
    });
}
@end
