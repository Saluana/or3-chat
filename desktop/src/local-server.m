#import "shell.h"
#import <Security/Security.h>
#import <IOKit/ps/IOPowerSources.h>
#import <sys/stat.h>

// The server's database is not part of the agent connector's journal or rollback snapshots.
static NSString *serverDirectory(void) {
    if (NSProcessInfo.processInfo.environment[@"OR3_AGENT_DATA_DIR"])
        return [dataDirectory() stringByAppendingString:@".local-server"];
    NSURL *support = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
                                                        inDomains:NSUserDomainMask].firstObject;
    return [support.path stringByAppendingPathComponent:@"OR3/Server"];
}

static BOOL privateFolder(NSString *path) {
    struct stat st;
    return path.isAbsolutePath && !lstat(path.fileSystemRepresentation, &st) && S_ISDIR(st.st_mode) &&
           st.st_uid == geteuid() && !(st.st_mode & 077);
}

// Only first creation can add an item. A missing or locked Keychain must never replace a database key.
static NSData *serverKey(NSString *directory, BOOL create) {
#ifdef OR3_CHECK
    // An isolated check home has no Keychain. Bind a deterministic test key to that home only.
    if (![directory hasPrefix:@"/private/tmp/"])
        return nil;
    return [@"00000000000000000000000000000001" dataUsingEncoding:NSASCIIStringEncoding];
#else
    NSMutableDictionary *item = [@{
        (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService : @"net.or3.mac.local-server",
        (__bridge id)kSecAttrAccount : directory,
        (__bridge id)kSecReturnData : @YES
    } mutableCopy];
    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)item, &result);
    NSData *key = CFBridgingRelease(result);
    if (status == errSecSuccess)
        return [key isKindOfClass:NSData.class] && key.length == 32 ? key : nil;
    if (!create || status != errSecItemNotFound)
        return nil;
    unsigned char bytes[32];
    arc4random_buf(bytes, sizeof(bytes));
    key = [NSData dataWithBytes:bytes length:sizeof(bytes)];
    [item removeObjectForKey:(__bridge id)kSecReturnData];
    item[(__bridge id)kSecAttrLabel] = @"OR3 local server";
    item[(__bridge id)kSecValueData] = key;
    return SecItemAdd((__bridge CFDictionaryRef)item, NULL) == errSecSuccess ? key : nil;
#endif
}

// A request stays on private pipes. Never pass key material in arguments, logs or the environment.
static NSData *privateRequest(NSString *folder, BOOL create, NSDictionary *request) {
    NSData *key = serverKey(folder, create);
    if (!key)
        return nil;
    NSMutableString *hex = [NSMutableString new];
    const unsigned char *bytes = key.bytes;
    for (NSUInteger i = 0; i < key.length; i++)
        [hex appendFormat:@"%02x", bytes[i]];
    NSMutableDictionary *body = request.mutableCopy;
    body[@"key"] = hex;
    NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:body options:0 error:nil] mutableCopy];
    [line appendBytes:"\n" length:1];
    return line;
}

static NSData *launchMessage(NSString *folder, BOOL create, BOOL resume) {
    NSFileManager *files = NSFileManager.defaultManager;
    if (create && ![files fileExistsAtPath:folder] &&
        ![files createDirectoryAtPath:folder withIntermediateDirectories:YES
                           attributes:@{NSFilePosixPermissions : @0700} error:nil])
        return nil;
    if (!privateFolder(folder))
        return nil;
    NSArray *contents = [files contentsOfDirectoryAtPath:folder error:nil];
    if (!contents || (![contents containsObject:@"server.json"] && (contents.count || !create)))
        return nil;
    return privateRequest(folder, !contents.count && create, @{@"directory" : folder, @"resume" : @(resume)});
}

static NSTask *node(NSString *resources, NSString *script) {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:[resources stringByAppendingPathComponent:@"bin/node"]];
    task.arguments = @[ [resources stringByAppendingPathComponent:script] ];
    task.currentDirectoryURL = [NSURL fileURLWithPath:resources];
    task.environment = @{ @"HOME" : NSHomeDirectory(), @"PATH" : @"/usr/bin:/bin" };
    task.standardError = NSFileHandle.fileHandleWithNullDevice;
    return task;
}

// Synchronous in a worker queue. Both helpers use an existing Keychain item, including during rollback.
static NSData *runHelper(NSString *resources, NSString *script, NSDictionary *request, BOOL readOutput) {
    NSData *message = privateRequest(serverDirectory(), NO, request);
    if (!message)
        return nil;
    NSTask *task = node(resources, script);
    NSPipe *input = [NSPipe pipe], *output = readOutput ? [NSPipe pipe] : nil;
    task.standardInput = input;
    task.standardOutput = output ?: (id)NSFileHandle.fileHandleWithNullDevice;
    if (![task launchAndReturnError:nil])
        return nil;
    BOOL sent = [input.fileHandleForWriting writeData:message error:nil];
    [input.fileHandleForWriting closeFile];
    NSData *result = readOutput ? [output.fileHandleForReading readDataToEndOfFileAndReturnError:nil] : NSData.data;
    [task waitUntilExit];
    return sent && task.terminationStatus == 0 ? result : nil;
}

// Implemented in local-access.m. The returned block revokes pending authorization and closes both surfaces.
dispatch_block_t beginLocalAccess(LocalServer *server, NSString *action, NSWindow *window,
                                  NSDictionary *(^read)(void), void (^then)(BOOL));

// Only the bundled supervisor has this pipe. Never treat a process answering on the old port as our server.
static NSDictionary *readHandshake(NSFileHandle *output, BOOL resume) {
    NSMutableData *line = [NSMutableData new];
    while (line.length < 8192) {
        char bytes[2048];
        ssize_t count = read(output.fileDescriptor, bytes, sizeof(bytes));
        if (count < 0 && errno == EINTR)
            continue;
        if (count <= 0)
            return nil;
        [line appendBytes:bytes length:(NSUInteger)count];
        if (memchr(bytes, '\n', count))
            break;
    }
    if (line.length >= 8192)
        return nil;
    NSDictionary *reply = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
    if (![reply isKindOfClass:NSDictionary.class] ||
        !matches(reply[@"origin"], @"^https://127\\.0\\.0\\.1:[1-9][0-9]{3,4}$") ||
        ![originOf([NSURL URLWithString:reply[@"origin"]]) isEqual:reply[@"origin"]] ||
        (reply[@"manualSignIn"] && (resume || ![reply[@"manualSignIn"] isEqual:@YES] || reply[@"code"] || reply[@"verifier"])) ||
        (!resume && !reply[@"manualSignIn"] && (!matches(reply[@"code"], @"^[A-Za-z0-9_-]{43}$") ||
                     !matches(reply[@"verifier"], @"^[A-Za-z0-9_-]{43,128}$"))) ||
        ![reply[@"certificate"] isKindOfClass:NSString.class])
        return nil;
    return reply;
}

@implementation LocalServer {
    NSString *_resources, *_origin;
    dispatch_block_t _closeAccess;
    BOOL _archiving;
    NSTask *_task;
    NSFileHandle *_input;
    NSFileHandle *_output;
    NSMutableData *_buffer;
    NSMutableDictionary<NSString *, void (^)(NSDictionary *)> *_requests;
    id _awake;
    NSTimer *_checkPower;
    NSData *_certificate;
    void (^_ready)(NSDictionary *);
    NSMutableArray<dispatch_block_t> *_stopped;
}
- (instancetype)initWithResources:(NSString *)resources {
    if ((self = [super init])) {
        _resources = resources;
        _remoteDirectory = [NSString stringWithContentsOfFile:[resources stringByAppendingPathComponent:@"remote-origin.txt"]
                                                     encoding:NSUTF8StringEncoding error:nil];
    }
    return self;
}
- (NSString *)status {
    if (self.origin)
        return @"running";
    NSFileManager *files = NSFileManager.defaultManager;
    for (NSString *file in @[ @"bin/node", @"local-server.mjs", @"local-server.cnf", @"local-server/server/index.mjs" ])
        if (![files fileExistsAtPath:[_resources stringByAppendingPathComponent:file]])
            return @"unavailable";
    NSString *path = serverDirectory();
    if (![files fileExistsAtPath:path])
        return @"absent";
    if (!privateFolder(path))
        return @"unavailable";
    NSArray *contents = [files contentsOfDirectoryAtPath:path error:nil];
    if (!contents || (contents.count && ![contents containsObject:@"server.json"]))
        return @"unavailable";
    return contents.count ? @"stopped" : @"absent";
}
- (NSString *)origin {
    return _task.running && _certificate ? _origin : nil;
}
- (void)startCreating:(BOOL)create resume:(BOOL)resume then:(void (^)(NSDictionary *))then {
    if (_archiving || _task || _ready || [self.status isEqual:@"unavailable"]) {
        then(nil);
        return;
    }
    then = [then copy];
    _ready = then;
    // Keychain access may need the person to unlock it. Keep AppKit responsive while it waits.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSData *message = launchMessage(serverDirectory(), create, resume);
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self->_ready != then)
                return;
            if (!message) {
                [self stop:nil];
                return;
            }
            [self launch:message resume:resume];
        });
    });
}
- (void)launch:(NSData *)message resume:(BOOL)resume {
    NSTask *task = node(_resources, @"local-server.mjs");
    NSPipe *input = [NSPipe pipe], *output = [NSPipe pipe];
    task.standardInput = input;
    task.standardOutput = output;
    task.terminationHandler = ^(NSTask *done) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self->_task != done)
                return;
            BOOL lost = self->_certificate != nil;
            self->_task = nil;
            [self stop:nil];
            NSArray *waiting = self->_stopped;
            self->_stopped = nil;
            for (dispatch_block_t finished in waiting)
                finished();
            if (lost && self.lost)
                self.lost();
        });
    };
    if (![task launchAndReturnError:nil]) {
        [self stop:nil];
        return;
    }
    _task = task;
    _input = input.fileHandleForWriting;
    if (![_input writeData:message error:nil]) {
        [self stop:nil];
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self->_task == task && self->_ready)
            [self stop:nil];
    });
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSDictionary *message = readHandshake(output.fileHandleForReading, resume);
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self->_task != task || !self->_ready)
                return;
            NSData *certificate = message ? [[NSData alloc] initWithBase64EncodedString:message[@"certificate"] options:0] : nil;
            if (!certificate.length || !task.running) {
                [self stop:nil];
                return;
            }
            self->_origin = message[@"origin"];
            self->_certificate = certificate;
            void (^ready)(NSDictionary *) = self->_ready;
            self->_ready = nil;
            self->_manualSignIn = message[@"manualSignIn"] != nil;
            if (self.remoteDirectory && [message[@"remote"] isEqual:@YES])
                [self listen:output.fileHandleForReading];
            ready(resume || self->_manualSignIn ? @{} : @{@"code" : message[@"code"], @"verifier" : message[@"verifier"]});
        });
    });
}
// The child returns complete lines to this private pipe. Bind callbacks to the
// exact instance so an old reply cannot open a URL after a restart or switch.
- (void)listen:(NSFileHandle *)output {
    _output = output;
    _requests = [NSMutableDictionary new];
    _buffer = [NSMutableData new];
    __weak LocalServer *weak = self;
    output.readabilityHandler = ^(NSFileHandle *file) {
        NSData *chunk = file.availableData;
        if (!chunk.length)
            file.readabilityHandler = nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            [weak receive:chunk from:file];
        });
    };
    [self remote:@"status" device:nil then:nil];
}
- (void)receive:(NSData *)chunk from:(NSFileHandle *)output {
    if (output != _output || !self.origin)
        return;
    [_buffer appendData:chunk];
    while (_buffer.length) {
        const char *start = _buffer.bytes;
        const char *end = memchr(start, '\n', _buffer.length);
        if (!end) {
            if (_buffer.length > 65536)
                [self stopRemote];
            return;
        }
        NSRange line = NSMakeRange(0, end - start + 1);
        NSDictionary *frame = [NSJSONSerialization JSONObjectWithData:[_buffer subdataWithRange:line] options:0 error:nil];
        [_buffer replaceBytesInRange:line withBytes:NULL length:0];
        if (![frame isKindOfClass:NSDictionary.class] || ![frame[@"id"] isKindOfClass:NSString.class])
            continue;
        NSString *key = frame[@"id"];
        void (^finish)(NSDictionary *) = _requests[key];
        if (finish) {
            [_requests removeObjectForKey:key];
            NSDictionary *result = [frame[@"result"] isKindOfClass:NSDictionary.class] ? frame[@"result"] : nil;
            [self power:[result[@"keepAwake"] isEqual:@YES] && ![result[@"mode"] isEqual:@"off"]
                  ready:[result[@"state"] isEqual:@"ready"]];
            finish(result);
        }
    }
}
- (void)power:(BOOL)enabled ready:(BOOL)ready {
    if (enabled && !_checkPower) {
        __weak LocalServer *weak = self;
        _checkPower = [NSTimer scheduledTimerWithTimeInterval:15 repeats:YES block:^(NSTimer *timer) {
            [weak remote:@"status" device:nil then:nil];
        }];
    } else if (!enabled) {
        [_checkPower invalidate];
        _checkPower = nil;
    }
    BOOL plugged = NO;
    if (enabled && ready) {
        CFTypeRef info = IOPSCopyPowerSourcesInfo();
        if (info) {
            CFStringRef source = IOPSGetProvidingPowerSourceType(info);
            plugged = source && CFEqual(source, CFSTR(kIOPMACPowerKey));
            CFRelease(info);
        }
    }
    if (plugged && !_awake)
        _awake = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityIdleSystemSleepDisabled
                                                             reason:@"Keep the OR3 workspace available while plugged in"];
    if (!plugged && _awake) {
        [NSProcessInfo.processInfo endActivity:_awake];
        _awake = nil;
    }
}
- (void)remote:(NSString *)action device:(NSString *)device then:(void (^)(NSDictionary *))then {
    if (!then)
        then = ^(NSDictionary *unused) {};
    if (!_output || !self.origin || _requests.count >= 8) {
        then(nil);
        return;
    }
    NSString *key = NSUUID.UUID.UUIDString;
    NSDictionary *body = @{ @"id" : key, @"action" : action, @"deviceId" : device ?: @"" };
    NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:body options:0 error:nil] mutableCopy];
    [line appendBytes:"\n" length:1];
    if (![_input writeData:line error:nil]) {
        then(nil);
        return;
    }
    _requests[key] = [then copy];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 25 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        void (^finish)(NSDictionary *) = self->_requests[key];
        if (finish) {
            [self->_requests removeObjectForKey:key];
            finish(nil);
        }
    });
}
- (void)stopRemote {
    _output.readabilityHandler = nil;
    _output = nil;
    _buffer = nil;
    [self power:NO ready:NO];
    NSArray *pending = _requests.allValues;
    _requests = nil;
    for (void (^finish)(NSDictionary *) in pending)
        finish(nil);
}
- (BOOL)resetRemote {
    NSString *path = [serverDirectory() stringByAppendingString:@".remote"];
    if (![NSFileManager.defaultManager fileExistsAtPath:path])
        return YES;
    return [@"reset" writeToFile:[path stringByAppendingString:@"-reset"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
}
- (void)stop:(dispatch_block_t)finished {
    _origin = nil;
    [self stopRemote];
    _certificate = nil;
    if (_closeAccess) {
        _closeAccess();
        _closeAccess = nil;
    }
    NSTask *task = _task;
    if (_input) {
        [_input closeFile];
        _input = nil;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (task.running)
                [task terminate];
        });
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (task.running)
                kill(task.processIdentifier, SIGKILL);
        });
    }
    if (_ready) {
        void (^ready)(NSDictionary *) = _ready;
        _ready = nil;
        ready(nil);
    }
    if (finished) {
        if (task) {
            _stopped = _stopped ?: [NSMutableArray new];
            [_stopped addObject:finished];
        } else
            finished();
    }
}
- (BOOL)restorePending {
    NSString *marker = [serverDirectory() stringByAppendingString:@".restore-pending"];
    struct stat info;
    return lstat(marker.fileSystemRepresentation, &info) == 0;
}
// Called after a verified launch, including the first launch after a crash.
// A pending swap can still roll back and must never clear the original outbox.
- (void)finishRestore:(void (^)(BOOL))then {
    NSString *origin = self.origin;
    NSString *path = [serverDirectory() stringByAppendingPathComponent:@".reset-workspace"];
    struct stat st;
    if (!origin || self.restorePending) {
        then(NO);
        return;
    }
    if (lstat(path.fileSystemRepresentation, &st)) {
        then(errno == ENOENT);
        return;
    }
    if (!S_ISREG(st.st_mode) || st.st_uid != geteuid() || (st.st_mode & 077) || st.st_nlink != 1 ||
        st.st_size > 64 || ![[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqual:origin]) {
        then(NO);
        return;
    }
    [Workspace clearDataForOrigin:origin then:^{
        then([origin isEqual:self.origin] && unlink(path.fileSystemRepresentation) == 0);
    }];
}
- (void)archive:(NSString *)action path:(NSString *)path then:(void (^)(BOOL))then {
    BOOL needsFile = [action isEqual:@"backup"] || [action isEqual:@"restore"];
    BOOL commit = [action isEqual:@"commit"];
    if (_archiving || _ready || (_task && !commit) ||
        (needsFile ? !path.isAbsolutePath : !commit && ![action isEqual:@"rollback"])) {
        then(NO);
        return;
    }
    _archiving = YES;
    NSMutableDictionary *request = [@{@"action" : action, @"directory" : serverDirectory()} mutableCopy];
    if (needsFile)
        request[@"path"] = path;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        BOOL done = runHelper(self->_resources, @"local-server-backup.mjs", request, NO) != nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            self->_archiving = NO;
            then(done);
        });
    });
}
- (void)access:(NSString *)action window:(NSWindow *)window then:(void (^)(BOOL))then {
    BOOL admin = [action isEqual:@"admin"] || [action isEqual:@"invite"];
    if (!self.origin || _archiving || !(admin || [action isEqual:@"credentials"])) {
        then(NO);
        return;
    }
    if (_closeAccess)
        _closeAccess();
    NSString *resources = _resources;
    _closeAccess = beginLocalAccess(self, action, window, ^NSDictionary *{
        NSData *output = runHelper(resources, @"local-server-access.mjs", @{@"action" : admin ? @"admin" : action}, YES);
        if (!output.length || output.length > 4096)
            return nil;
        NSDictionary *values = [NSJSONSerialization JSONObjectWithData:output options:0 error:nil];
        if (![values isKindOfClass:NSDictionary.class])
            return nil;
        NSArray *required = admin ? @[ @"adminUsername", @"adminPassword" ] :
            @[ @"email", @"password", @"adminUsername", @"adminPassword" ];
        if (values.count != required.count)
            return nil;
        for (NSString *field in required)
            if (![values[field] isKindOfClass:NSString.class] || ![values[field] length] || [values[field] length] > 256)
                return nil;
        return values;
    }, then);
}
- (void)answer:(NSURLAuthenticationChallenge *)challenge completion:(TrustAnswer)completion {
    NSURLProtectionSpace *space = challenge.protectionSpace;
    if (![space.authenticationMethod isEqual:NSURLAuthenticationMethodServerTrust] ||
        ![space.host isEqual:@"127.0.0.1"]) {
        completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
        return;
    }
    // No system-wide certificate exception. A different port, different leaf, or stopped child fails closed.
    NSURL *address = [NSURL URLWithString:self.origin ?: @""];
    SecTrustRef trust = space.serverTrust;
    if (trust && [space.protocol isEqual:@"https"] && [space.host isEqual:address.host] && space.port == address.port.integerValue) {
        NSArray *chain = CFBridgingRelease(SecTrustCopyCertificateChain(trust));
        SecCertificateRef leaf = (__bridge SecCertificateRef)chain.firstObject;
        if (leaf && [_certificate isEqual:CFBridgingRelease(SecCertificateCopyData(leaf))]) {
            completion(NSURLSessionAuthChallengeUseCredential, [NSURLCredential credentialForTrust:trust]);
            return;
        }
    }
    completion(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
}
@end
