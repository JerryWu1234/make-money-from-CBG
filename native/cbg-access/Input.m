#import <ApplicationServices/ApplicationServices.h>
#import <Cocoa/Cocoa.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <mach/mach_time.h>

#ifndef CBG_INPUT_STARTUP_TIMEOUT_MS
#define CBG_INPUT_STARTUP_TIMEOUT_MS 5000
#endif
// Compile-only monitor backend for protocol/startup regressions. It never posts OS input.
#ifdef CBG_INPUT_TEST_MONITOR
#ifndef CBG_INPUT_TEST_MONITOR_DELAY_MS
#define CBG_INPUT_TEST_MONITOR_DELAY_MS 0
#endif
#ifndef CBG_INPUT_TEST_MONITOR_READY
#define CBG_INPUT_TEST_MONITOR_READY 1
#endif
#define CGEventPost(...) ((void)0)
#endif

static const int64_t marker = 0x43424741;
static _Atomic bool stopped = false, preempted = false, tapReady = false, ownsInput = false, executingCommand = false;
_Static_assert(ATOMIC_LLONG_LOCK_FREE == 2 && ATOMIC_INT_LOCK_FREE == 2 && ATOMIC_BOOL_LOCK_FREE == 2,
  "event tap diagnostics require lock-free atomics");
static mach_timebase_info_data_t inputTimebase;
static _Atomic uint64_t inputGrantAtNs = 0, inputGrantEpoch = 0;
static _Atomic uint64_t grantPointerXBits = 0, grantPointerYBits = 0;
static _Atomic bool grantPointerAvailable = false;
static _Atomic unsigned preemptionRecordState = 0, firstPreemptionType = 0;
// The process-wide record remains immutable for diagnostic runs. For later
// activities retain just the first event type and time, without key or pointer data.
static _Atomic uint64_t interruptedEpoch = 0, interruptedTimeNs = 0;
static _Atomic unsigned interruptedType = 0;
static _Atomic uint64_t firstEventAtNs = 0, firstCallbackAtNs = 0, firstGrantAtNs = 0, firstGrantEpoch = 0;
static _Atomic int64_t firstSourcePid = 0, firstUserData = 0;
static _Atomic int64_t firstSourceStateID = 0, firstMouseDeltaX = 0, firstMouseDeltaY = 0;
static _Atomic uint64_t firstMouseXBits = 0, firstMouseYBits = 0, firstGrantPointerXBits = 0, firstGrantPointerYBits = 0;
static _Atomic bool firstOwnedInput = false, firstTapDisabled = false;
static _Atomic bool firstHasMouse = false, firstMouseLocationAvailable = false, firstGrantPointerAvailable = false;
_Static_assert(sizeof(double) == sizeof(uint64_t), "diagnostic coordinates use lock-free uint64 bit storage");
static uint64_t coordinateBits(double value) {
  union { double coordinate; uint64_t bits; } storage = {.coordinate = value};
  return storage.bits;
}
static double coordinateValue(uint64_t bits) {
  union { double coordinate; uint64_t bits; } storage = {.bits = bits};
  return storage.coordinate;
}
typedef struct {
  uint32_t type;
  uint64_t timestampNs;
  int64_t sourcePid, userData, sourceStateID, deltaX, deltaY;
  CGPoint location;
  bool hasMouse, locationAvailable;
} InputEventMetadata;
static uint64_t inputAbsoluteNs(void) {
  return (uint64_t)((__uint128_t)mach_absolute_time() * inputTimebase.numer / inputTimebase.denom);
}
static NSDictionary *inputPreemptionDiagnostic(void) {
  if (atomic_load_explicit(&preemptionRecordState, memory_order_acquire) != 2) return @{};
  NSMutableDictionary *value = [@{@"diagnosticSchema": @2,
    @"recordScope": @"first-preemption-in-helper-process", @"helperPid": @(getpid()),
    @"eventType": @(atomic_load(&firstPreemptionType)),
    @"eventTimestampNs": [NSString stringWithFormat:@"%llu", (unsigned long long)atomic_load(&firstEventAtNs)],
    @"callbackTimestampNs": [NSString stringWithFormat:@"%llu", (unsigned long long)atomic_load(&firstCallbackAtNs)],
    @"grantTimestampNs": [NSString stringWithFormat:@"%llu", (unsigned long long)atomic_load(&firstGrantAtNs)],
    @"authorizationEpoch": @(atomic_load(&firstGrantEpoch)),
    @"sourcePid": @(atomic_load(&firstSourcePid)), @"userData": @(atomic_load(&firstUserData)),
    @"sourceStateID": @(atomic_load(&firstSourceStateID)),
    @"ownsInput": @(atomic_load(&firstOwnedInput)), @"tapDisabled": @(atomic_load(&firstTapDisabled)),
    @"coordinateSource": @"CGEventGetLocation-global-display-coordinates",
    @"deltaSource": @"kCGMouseEventDeltaX/Y-since-prior-mouse-movement",
    @"grantPointerAvailable": @(atomic_load(&firstGrantPointerAvailable))} mutableCopy];
  if (atomic_load(&firstGrantPointerAvailable))
    value[@"grantPointer"] = @{@"x": @(coordinateValue(atomic_load(&firstGrantPointerXBits))),
      @"y": @(coordinateValue(atomic_load(&firstGrantPointerYBits)))};
  if (atomic_load(&firstHasMouse)) {
    NSMutableDictionary *mouse = [@{@"deltaX": @(atomic_load(&firstMouseDeltaX)),
      @"deltaY": @(atomic_load(&firstMouseDeltaY)),
      @"locationAvailable": @(atomic_load(&firstMouseLocationAvailable))} mutableCopy];
    if (atomic_load(&firstMouseLocationAvailable))
      mouse[@"location"] = @{@"x": @(coordinateValue(atomic_load(&firstMouseXBits))),
        @"y": @(coordinateValue(atomic_load(&firstMouseYBits)))};
    value[@"mouse"] = mouse;
  }
  return value;
}
static NSDictionary *activityPreemptionDiagnostic(NSDictionary *lease) {
  uint64_t epoch = [lease[@"authorizationEpoch"] unsignedLongLongValue];
  if (!epoch) return @{};
  if (atomic_load_explicit(&preemptionRecordState, memory_order_acquire) == 2 &&
      atomic_load(&firstGrantEpoch) == epoch)
    return inputPreemptionDiagnostic();
  if (atomic_load(&interruptedEpoch) != epoch) return @{};
  unsigned type = atomic_load(&interruptedType);
  uint64_t timeNs = atomic_load(&interruptedTimeNs);
  if (atomic_load(&interruptedEpoch) != epoch) return @{};
  return @{@"diagnosticSchema": @3, @"recordScope": @"first-preemption-in-activity",
           @"helperPid": @(getpid()), @"eventType": @(type),
           @"eventTimestampNs": [NSString stringWithFormat:@"%llu", (unsigned long long)timeNs],
           @"tapDisabled": @(type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput)};
}
static bool postedAny = false;
static double proofDeadline = 0;
static uint64_t acceptedGeneration = 0;
static int64_t acceptedStopEpoch = -1;
static NSString *acceptedSessionEpoch = nil, *acceptedHostInstance = nil;
static pthread_mutex_t activityLock = PTHREAD_MUTEX_INITIALIZER;
static NSDictionary *activeActivity = nil;
static uint64_t highestActivityEpoch = 0;
static double activityDeadline = 0, progressDeadline = 0;
static CGDirectDisplayID activityDisplay = kCGNullDirectDisplay;
static NSString *lastPostedAction = nil;
static NSMutableSet *creditedActions;
static void writeResult(NSDictionary *value);
static double monotonicMs(void) {
  static mach_timebase_info_data_t timebase;
  if (!timebase.denom) mach_timebase_info(&timebase);
  return (double)mach_continuous_time() * timebase.numer / timebase.denom / 1000000.0;
}
static bool timely(double now, double lease, double progress) { return now < lease && now < progress; }
static bool displayAvailable(CGDirectDisplayID display) {
  return display != kCGNullDirectDisplay && CGDisplayIsOnline(display) && CGDisplayIsActive(display) && !CGDisplayIsAsleep(display);
}
static CGDirectDisplayID displayAt(CGPoint point) {
  CGDirectDisplayID displays[32]; uint32_t count = 0;
  if (CGGetActiveDisplayList(32, displays, &count) != kCGErrorSuccess) return kCGNullDirectDisplay;
  for (uint32_t index = 0; index < count; index++)
    if (displayAvailable(displays[index]) && CGRectContainsPoint(CGDisplayBounds(displays[index]), point)) return displays[index];
  return kCGNullDirectDisplay;
}
static bool anyDisplay(void) {
  CGDirectDisplayID displays[32]; uint32_t count = 0;
  if (CGGetActiveDisplayList(32, displays, &count) != kCGErrorSuccess) return false;
  for (uint32_t index = 0; index < count; index++) if (displayAvailable(displays[index])) return true;
  return false;
}
static bool authorityMatches(NSDictionary *request) {
  NSDictionary *plan = request[@"plan"];
  return acceptedHostInstance &&
         [request[@"hostInstanceEpoch"] isEqual:acceptedHostInstance] &&
         [request[@"hostGeneration"] unsignedLongLongValue] ==
             acceptedGeneration &&
         [plan[@"stopEpoch"] longLongValue] == acceptedStopEpoch &&
         [plan[@"browserSessionEpoch"] isEqual:acceptedSessionEpoch];
}
static void emergencyStop(int signalNumber) {
  stopped = true;
  preempted = true;
}

static int treeBudget = 0;
static CFMachPortRef activeMonitorTap = NULL;
static pthread_mutex_t monitorLock = PTHREAD_MUTEX_INITIALIZER;
static bool monitorState(bool ready, bool enabled) { return ready && enabled; }
static bool inputMonitorActive(void) {
#ifdef CBG_INPUT_TEST_MONITOR
  return monitorState(tapReady, tapReady);
#else
  pthread_mutex_lock(&monitorLock);
  CFMachPortRef tap = activeMonitorTap;
  if (tap)
    CFRetain(tap);
  pthread_mutex_unlock(&monitorLock);
  bool enabled = tap && CGEventTapIsEnabled(tap);
  if (tap)
    CFRelease(tap);
  return monitorState(tapReady, enabled);
#endif
}
static id attr(AXUIElementRef el, CFStringRef name) {
  CFTypeRef value = NULL;
  if (AXUIElementCopyAttributeValue(el, name, &value) != kAXErrorSuccess)
    return nil;
  return CFBridgingRelease(value);
}
static NSString *str(AXUIElementRef el, CFStringRef name) {
  id value = attr(el, name);
  return [value isKindOfClass:NSString.class] ? value
         : [value isKindOfClass:NSURL.class]  ? [value absoluteString]
                                              : @"";
}
static NSValue *bounds(AXUIElementRef el) {
  id p = attr(el, kAXPositionAttribute), s = attr(el, kAXSizeAttribute);
  if (!p || !s || CFGetTypeID((__bridge CFTypeRef)p) != AXValueGetTypeID() ||
      CFGetTypeID((__bridge CFTypeRef)s) != AXValueGetTypeID())
    return nil;
  CGPoint point;
  CGSize size;
  if (!AXValueGetValue((__bridge AXValueRef)p, kAXValueCGPointType, &point) ||
      !AXValueGetValue((__bridge AXValueRef)s, kAXValueCGSizeType, &size))
    return nil;
  return [NSValue valueWithRect:NSRectFromCGRect((CGRect){point, size})];
}
static NSArray *tree(AXUIElementRef el, int depth) {
  if (depth == 0)
    treeBudget = 20000;
  if (depth > 14 || --treeBudget < 0)
    return @[];
  NSArray *children = attr(el, kAXChildrenAttribute);
  if (![children isKindOfClass:NSArray.class])
    return @[];
  NSMutableArray *result = [NSMutableArray array];
  for (id child in
       [children subarrayWithRange:NSMakeRange(0, MIN(children.count, 200))]) {
    [result addObject:child];
    [result
        addObjectsFromArray:tree((__bridge AXUIElementRef)child, depth + 1)];
  }
  return result;
}
static bool locked(void) {
  NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
  return !session || [session[@"CGSSessionScreenIsLocked"] boolValue] ||
         ![session[@"kCGSSessionOnConsoleKey"] boolValue];
}
typedef struct {
  bool stopped, preempted, tapReady, accessibility, inputMonitoring, locked,
      chromeForeground, displayAvailable;
} DesktopGuard;
static NSString *guardFailure(DesktopGuard state) {
  if (state.stopped || state.preempted)
    return @"input-stopped-or-user-preempted";
  if (!state.tapReady)
    return @"input-monitoring-not-active";
  if (!state.accessibility)
    return @"accessibility-permission-required";
  if (!state.inputMonitoring)
    return @"input-monitoring-permission-required";
  if (state.locked)
    return @"screen-locked-or-session-unavailable";
  if (!state.chromeForeground)
    return @"chrome-not-foreground";
  if (!state.displayAvailable) return @"display-unavailable";
  return nil;
}
static NSString *check(void) {
  return guardFailure((DesktopGuard){
      stopped, preempted, inputMonitorActive(), AXIsProcessTrusted(),
      CGPreflightListenEventAccess(), locked(),
      [NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier
          isEqual:@"com.google.Chrome"], anyDisplay()});
}
static bool mapCssRect(CGRect content, CGRect css, double width, double height,
                       CGRect *mapped) {
  if (!isfinite(content.origin.x + content.origin.y + content.size.width +
                content.size.height + css.origin.x + css.origin.y +
                css.size.width + css.size.height + width + height) ||
      width <= 0 || height <= 0 || css.size.width <= 0 ||
      css.size.height <= 0 || css.origin.x < 0 || css.origin.y < 0 ||
      CGRectGetMaxX(css) > width || CGRectGetMaxY(css) > height)
    return false;
  double sx = content.size.width / width, sy = content.size.height / height;
  if (sx < 0.5 || sx > 3 || fabs(sx - sy) > 0.02)
    return false;
  *mapped = CGRectMake(content.origin.x + css.origin.x * sx,
                       content.origin.y + css.origin.y * sy,
                       css.size.width * sx, css.size.height * sy);
  return CGRectContainsRect(content, *mapped);
}
typedef struct {
  double pointWidth, pointHeight, pixelWidth, pixelHeight, rotation;
} NativeDisplayMode;
static bool displayScaleMatches(CGSize desktop, NativeDisplayMode mode,
                                double cssScale, double dpr) {
  if (!isfinite(desktop.width + desktop.height + mode.pointWidth + mode.pointHeight +
      mode.pixelWidth + mode.pixelHeight + mode.rotation + cssScale + dpr) ||
      desktop.width <= 0 || desktop.height <= 0 || mode.pointWidth <= 0 ||
      mode.pointHeight <= 0 || mode.pixelWidth <= 0 || mode.pixelHeight <= 0 ||
      cssScale <= 0 || dpr <= 0 || fabs(mode.rotation) > 0.001 ||
      fabs(desktop.width - mode.pointWidth) > 0.5 ||
      fabs(desktop.height - mode.pointHeight) > 0.5) return false;
  // Use pixel/point dimensions from the same mode, never mix rotated axes.
  double backingX = mode.pixelWidth / mode.pointWidth,
         backingY = mode.pixelHeight / mode.pointHeight;
  return isfinite(backingX + backingY) && fabs(backingX - backingY) <= 0.02 &&
    fabs(dpr - backingX * cssScale) <= 0.15;
}
// Lifecycle callers hold activityLock. The event tap only reads this atomic
// mirror and never waits for lifecycle system calls or touches Objective-C state.
static void publishInputOwnership(void) {
  bool granted = activeActivity != nil;
  if (granted) {
    atomic_store(&inputGrantEpoch, [activeActivity[@"authorizationEpoch"] unsignedLongLongValue]);
    atomic_store(&inputGrantAtNs, inputAbsoluteNs());
  }
  atomic_store_explicit(&ownsInput, granted, memory_order_release);
}
static void captureGrantPointer(void) {
  // Ordinary grant thread only. A snapshot is read, never posted or modified.
  CGEventRef snapshot = CGEventCreate(NULL);
  CGPoint point = snapshot ? CGEventGetLocation(snapshot) : CGPointZero;
  bool available = snapshot && isfinite(point.x + point.y);
  atomic_store(&grantPointerXBits, coordinateBits(point.x));
  atomic_store(&grantPointerYBits, coordinateBits(point.y));
  atomic_store(&grantPointerAvailable, available);
  if (snapshot) CFRelease(snapshot);
}
static void releaseInputOwnership(void) {
  atomic_store_explicit(&ownsInput, false, memory_order_release);
}
static void invalidateActivityFor(NSDictionary *expected, NSString *reason, bool notify) {
  pthread_mutex_lock(&activityLock);
  if (expected && (!activeActivity || ![expected[@"activityId"] isEqual:activeActivity[@"activityId"]] ||
    ![expected[@"authorizationEpoch"] isEqual:activeActivity[@"authorizationEpoch"]])) { pthread_mutex_unlock(&activityLock); return; }
  NSString *activityId = activeActivity[@"activityId"];
  NSDictionary *invalidated = activeActivity;
  activeActivity = nil;
  activityDeadline = progressDeadline = 0;
  activityDisplay = kCGNullDirectDisplay;
  releaseInputOwnership();
  pthread_mutex_unlock(&activityLock);
  stopped = true;
  if (notify && activityId) writeResult(@{@"kind": @"activity-invalidated", @"activityId": activityId,
    @"authorizationEpoch": invalidated[@"authorizationEpoch"], @"stopEpoch": invalidated[@"stopEpoch"],
    @"browserSessionEpoch": invalidated[@"browserSessionEpoch"], @"hostGeneration": invalidated[@"hostGeneration"],
    @"hostInstanceEpoch": invalidated[@"hostInstanceEpoch"], @"reason": reason,
    @"inputPreemption": activityPreemptionDiagnostic(invalidated)});
}
static void invalidateActivity(NSString *reason, bool notify) { invalidateActivityFor(nil, reason, notify); }
static NSDictionary *activityStatus(void) {
  pthread_mutex_lock(&activityLock);
  NSDictionary *value = @{@"active": @((bool)(activeActivity && ownsInput && !stopped && !preempted &&
      timely(monotonicMs(), activityDeadline, progressDeadline))), @"lease": activeActivity ?: @{},
    @"expired": @((bool)(activeActivity && !timely(monotonicMs(), activityDeadline, progressDeadline)))};
  pthread_mutex_unlock(&activityLock);
  return value;
}
static bool sameActivity(NSDictionary *lease) {
  return activeActivity && [lease[@"activityId"] isEqual:activeActivity[@"activityId"]] &&
    [lease[@"authorizationEpoch"] isEqual:activeActivity[@"authorizationEpoch"]] &&
    [lease[@"stopEpoch"] longLongValue] == acceptedStopEpoch && [lease[@"browserSessionEpoch"] isEqual:acceptedSessionEpoch];
}
static NSString *activityFailure(NSDictionary *lease) {
  pthread_mutex_lock(&activityLock);
  NSString *error = !sameActivity(lease) || !ownsInput ? @"native-workflow-activity-required" :
    !timely(monotonicMs(), activityDeadline, progressDeadline) ? @"native-workflow-activity-expired" : nil;
  pthread_mutex_unlock(&activityLock);
  return error;
}
static void checkActivityWatchdog(NSDictionary *lease, bool expired,
    CGDirectDisplayID display, NSString *(^checkDesktop)(void),
    bool (^checkDisplay)(CGDirectDisplayID),
    void (^invalidate)(NSDictionary *, NSString *)) {
  if (!lease) return;
  // An already-expired lease must lose authority before any WindowServer query.
  if (expired) { invalidate(lease, @"native-workflow-activity-expired"); return; }
  NSString *failure = checkDesktop();
  if (failure || (display && !checkDisplay(display)))
    invalidate(lease, failure ?: @"activity-display-unavailable");
}
static NSString *activityCommand(NSDictionary *request) {
  NSDictionary *lease = request[@"activity"];
  if (![lease isKindOfClass:NSDictionary.class] || ![request[@"hostInstanceEpoch"] isEqual:acceptedHostInstance] ||
    [request[@"hostGeneration"] unsignedLongLongValue] != acceptedGeneration ||
    [lease[@"stopEpoch"] longLongValue] != acceptedStopEpoch || ![lease[@"browserSessionEpoch"] isEqual:acceptedSessionEpoch]) return @"stale-native-activity-authority";
  NSString *command = request[@"command"], *identifier = lease[@"activityId"];
  if (![identifier isKindOfClass:NSString.class] || [identifier rangeOfString:@"^[a-zA-Z0-9_-]{1,100}$" options:NSRegularExpressionSearch].location == NSNotFound) return @"invalid-native-activity-id";
  pthread_mutex_lock(&activityLock);
  NSString *error = nil;
  if ([command isEqual:@"activity-end"]) {
    if (!sameActivity(lease)) error = @"stale-native-activity-end";
    else { activeActivity = nil; activityDeadline = progressDeadline = 0; releaseInputOwnership(); }
  } else {
    double now = NSDate.date.timeIntervalSince1970 * 1000;
    double ttl = [lease[@"expiresAt"] doubleValue] - now, progress = [lease[@"progressExpiresAt"] doubleValue] - now;
    uint64_t epoch = [lease[@"authorizationEpoch"] unsignedLongLongValue];
    if (!isfinite(ttl + progress) || ttl <= 0 || ttl > 15000 || progress <= 0 || progress > 180000) error = @"invalid-native-activity-expiry";
    else if ([command isEqual:@"activity-begin"]) {
      if (activeActivity || !epoch || epoch <= highestActivityEpoch) error = @"stale-or-busy-native-activity";
      else if ((error = check())) {}
      else {
        captureGrantPointer();
        double grantedAt = NSDate.date.timeIntervalSince1970 * 1000;
        if (stopped || preempted || [lease[@"expiresAt"] doubleValue] <= grantedAt || [lease[@"progressExpiresAt"] doubleValue] <= grantedAt) {
          error = @"native-workflow-activity-grant-failed";
        } else {
          highestActivityEpoch = epoch;
          NSMutableDictionary *saved = [lease mutableCopy]; saved[@"hostGeneration"] = @(acceptedGeneration); saved[@"hostInstanceEpoch"] = acceptedHostInstance; activeActivity = [saved copy];
          activityDeadline = monotonicMs() + [lease[@"expiresAt"] doubleValue] - grantedAt;
          progressDeadline = monotonicMs() + [lease[@"progressExpiresAt"] doubleValue] - grantedAt;
          activityDisplay = kCGNullDirectDisplay; lastPostedAction = nil; creditedActions = [NSMutableSet new];
          publishInputOwnership();
        }
      }
    } else if ([command isEqual:@"activity-renew"]) {
      if (!sameActivity(lease) || !ownsInput || !timely(monotonicMs(), activityDeadline, progressDeadline)) error = @"stale-native-activity-renewal";
      else {
        NSInteger sequence = [lease[@"progressSequence"] integerValue], prior = [activeActivity[@"progressSequence"] integerValue];
        if (sequence == prior && ![lease[@"progressExpiresAt"] isEqual:activeActivity[@"progressExpiresAt"]]) error = @"heartbeat-cannot-extend-progress";
        else if (sequence != prior && (sequence != prior + 1 || ![lease[@"progressActionId"] isEqual:lastPostedAction] || [creditedActions containsObject:lease[@"progressActionId"]])) error = @"unverified-native-activity-progress";
        else {
          if (sequence != prior) { [creditedActions addObject:lease[@"progressActionId"]]; progressDeadline = monotonicMs() + progress; }
          NSMutableDictionary *saved = [lease mutableCopy]; saved[@"hostGeneration"] = @(acceptedGeneration); saved[@"hostInstanceEpoch"] = acceptedHostInstance; activeActivity = [saved copy]; activityDeadline = monotonicMs() + ttl;
        }
      }
    } else error = @"unsupported-activity-command";
  }
  pthread_mutex_unlock(&activityLock);
  return error;
}
static NSString *postEvent(CGEventRef event, bool marksPosted) {
  NSString *error = check();
  if (!error) { pthread_mutex_lock(&activityLock); error = !activeActivity || !ownsInput || !timely(monotonicMs(), activityDeadline, progressDeadline) ? @"native-workflow-activity-expired" : nil; pthread_mutex_unlock(&activityLock); }
  if (!error && proofDeadline > 0 &&
      NSDate.date.timeIntervalSince1970 * 1000 > proofDeadline)
    error = @"target-proof-expired-before-input";
  if (!event)
    return @"event-create-failed";
  if (!error) {
    CGEventSetIntegerValueField(event, kCGEventSourceUserData, marker);
    CGEventPost(kCGHIDEventTap, event);
    if (marksPosted) postedAny = true;
  }
  CFRelease(event);
  return error;
}
static NSString *post(CGEventRef event) {
  return postEvent(event, true);
}
static void releaseButton(CGPoint point) {
  CGEventRef event = CGEventCreateMouseEvent(NULL, kCGEventLeftMouseUp, point,
                                             kCGMouseButtonLeft);
  if (event) {
    CGEventSetIntegerValueField(event, kCGEventSourceUserData, marker);
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
  }
}
static NSString *key(CGKeyCode code, CGEventFlags flags) {
  CGEventRef down = CGEventCreateKeyboardEvent(NULL, code, true);
  CGEventSetFlags(down, flags);
  NSString *error = post(down);
  if (error)
    return error;
  CGEventRef up = CGEventCreateKeyboardEvent(NULL, code, false);
  CGEventSetFlags(up, flags);
  CGEventSetIntegerValueField(up, kCGEventSourceUserData, marker);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(up);
  return check();
}
static bool queryFieldValueAllowed(NSString *field, NSString *value) {
  if (![value isKindOfClass:NSString.class] || ![@[@"price_min", @"price_max", @"level_min", @"level_max"] containsObject:field]) return false;
  NSString *pattern = [field hasPrefix:@"price_"] ? @"^(?:[0-9]{1,8}(?:\\.[0-9]{1,2})?)?$" : @"^(?:[0-9]{1,8})?$";
  return [value rangeOfString:pattern options:NSRegularExpressionSearch].location != NSNotFound;
}
static bool completeTextSelection(NSString *value, CFRange range) {
  return [value isKindOfClass:NSString.class] && range.location == 0 &&
    range.length >= 0 && (NSUInteger)range.length == value.length;
}
static bool unchangedTextFrame(CGRect expected, CGRect actual) {
  return isfinite(actual.origin.x + actual.origin.y + actual.size.width + actual.size.height) &&
    actual.size.width > 0 && actual.size.height > 0 &&
    fabs(expected.origin.x - actual.origin.x) <= 0.5 &&
    fabs(expected.origin.y - actual.origin.y) <= 0.5 &&
    fabs(expected.size.width - actual.size.width) <= 0.5 &&
    fabs(expected.size.height - actual.size.height) <= 0.5;
}
static NSString *textInputGuard(NSDictionary *request, pid_t expectedPid) {
  NSString *error = check();
  if (error) return error;
  if (!authorityMatches(request)) return @"stale-native-dispatch-generation";
  error = activityFailure(request[@"plan"][@"activity"]);
  if (error) return error;
  double now = NSDate.date.timeIntervalSince1970 * 1000;
  if (proofDeadline <= 0 || now < [request[@"proof"][@"sampledAt"] doubleValue] || now > proofDeadline)
    return @"target-proof-expired-before-input";
  if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != expectedPid)
    return @"native-text-application-changed";
  return nil;
}
static NSString *pageInputGuard(NSDictionary *request, pid_t expectedPid) {
  if (!authorityMatches(request)) return @"stale-native-dispatch-generation";
  NSString *error = activityFailure(request[@"plan"][@"activity"]);
  if (error) return error;
  double now = NSDate.date.timeIntervalSince1970 * 1000;
  if (now < [request[@"proof"][@"sampledAt"] doubleValue] || now >= proofDeadline)
    return @"target-proof-expired-before-input";
  error = check();
  if (error) return error;
  if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != expectedPid)
    return @"native-page-application-changed";
  // Desktop queries can themselves take time; recheck local authority afterwards.
  if (!authorityMatches(request)) return @"stale-native-dispatch-generation";
  error = activityFailure(request[@"plan"][@"activity"]);
  if (error) return error;
  now = NSDate.date.timeIntervalSince1970 * 1000;
  if (now < [request[@"proof"][@"sampledAt"] doubleValue] || now >= proofDeadline)
    return @"target-proof-expired-before-input";
  return stopped || preempted ? @"input-stopped-or-user-preempted" : nil;
}
// Readiness retries never create a new proof or dispatch. These callbacks also let
// pure regressions exercise the exact traversal without accessing another app.
typedef id (^PageAXRead)(id element, CFStringRef attribute, double timeout, AXError *status);
typedef NSString *(^PageAXGuard)(void);
typedef double (^PageAXClock)(void);
static id guardedPageAXRead(id element, CFStringRef attribute, PageAXRead read,
    PageAXGuard guard, PageAXClock clock, double deadline, NSString **error,
    bool optional) {
  *error = guard();
  if (*error) return nil;
  double remaining = deadline - clock();
  if (remaining <= 0) { *error = @"native-page-url-unverified"; return nil; }
  AXError status = kAXErrorFailure;
  id value = read(element, attribute, MIN(0.1, remaining / 1000), &status);
  // AX IPC can finish after the deadline or a concurrent authorization change.
  *error = guard();
  if (*error) return nil;
  if (clock() >= deadline) { *error = @"native-page-url-unverified"; return nil; }
  // Only AXChildren's explicit absence is a leaf. Messaging failures, or an
  // unreadable WebArea URL, never count as a zero-match/complete scan.
  bool absentChildren = optional && !value &&
    (status == kAXErrorNoValue || status == kAXErrorAttributeUnsupported);
  if (!absentChildren && (status != kAXErrorSuccess || !value)) {
    *error = @"native-page-ax-read-failed";
    return nil;
  }
  return value;
}
static NSString *pageAXString(id value) {
  return [value isKindOfClass:NSString.class] ? value :
    [value isKindOfClass:NSURL.class] ? [value absoluteString] : @"";
}
static bool scanPageAX(id element, int depth, int *budget, NSString *url,
    PageAXRead read, PageAXGuard guard, PageAXClock clock, double deadline,
    NSMutableArray *nodes, NSMutableArray *areas, NSString **error) {
  if (depth > 14 || --*budget < 0) {
    *error = @"native-page-ax-scan-incomplete";
    return false;
  }
  id children = guardedPageAXRead(element, kAXChildrenAttribute, read, guard, clock,
    deadline, error, true);
  if (*error) return false;
  if (!children) return true;
  if (![children isKindOfClass:NSArray.class] || [children count] > 200) {
    *error = @"native-page-ax-scan-incomplete";
    return false;
  }
  for (id child in children) {
    [nodes addObject:child];
    id role = guardedPageAXRead(child, kAXRoleAttribute, read, guard, clock,
      deadline, error, false);
    if (*error) return false;
    if (![role isKindOfClass:NSString.class] || ![role length]) {
      *error = @"native-page-ax-read-failed"; return false;
    }
    if ([role isEqual:@"AXWebArea"]) {
      id actualURL = guardedPageAXRead(child, CFSTR("AXURL"), read, guard, clock,
        deadline, error, false);
      if (*error) return false;
      NSString *urlString = pageAXString(actualURL);
      if (!urlString.length) { *error = @"native-page-ax-read-failed"; return false; }
      if ([urlString isEqual:url]) [areas addObject:child];
      if (areas.count > 1) { *error = @"native-page-url-unverified"; return false; }
    }
    if (![role isEqual:@"AXWebArea"] &&
        !scanPageAX(child, depth + 1, budget, url, read, guard, clock, deadline,
            nodes, areas, error)) return false;
  }
  return true;
}
static bool legacyDetailLinkMatches(AXUIElementRef el, NSString *serverId,
                                    NSString *eid) {
  NSString *urlStr = str(el, CFSTR("AXURL"));
  if (!urlStr.length) return false;
  NSURLComponents *u = [NSURLComponents componentsWithString:urlStr];
  if (![u.scheme isEqual:@"https"] || ![u.host isEqual:@"xyq.cbg.163.com"] ||
      ![u.path isEqual:@"/equip"])
    return false;
  NSString *server = nil, *linkEid = nil;
  for (NSURLQueryItem *q in u.queryItems) {
    if ([q.name isEqual:@"s"]) server = q.value;
    if ([q.name isEqual:@"eid"]) linkEid = q.value;
  }
  return [server isEqual:serverId] && [linkEid isEqual:eid];
}
static id findParentWithRole(AXUIElementRef el, NSString *targetRole, int maxHops) {
  id cur = (__bridge id)el;
  for (int i = 0; i < maxHops && cur; i++) {
    AXUIElementRef ref = (__bridge AXUIElementRef)cur;
    if ([str(ref, kAXRoleAttribute) isEqual:targetRole]) return cur;
    cur = attr(ref, kAXParentAttribute);
  }
  return nil;
}
// Collect visible AX text across hit and its descendants/parent for wrapper elements (e.g. <li>).
static NSString *appendNodeText(AXUIElementRef el, NSString *base,
                                bool includeSelfValue, bool includeParent,
                                bool includeChildren) {
  NSMutableString *out = [base ?: @"" mutableCopy];
  if (includeSelfValue)
    [out appendFormat:@" %@", str(el, kAXValueAttribute)];
  if (includeParent) {
    id parent = attr(el, kAXParentAttribute);
    if (parent) {
      [out appendFormat:@" %@ %@",
                        str((__bridge AXUIElementRef)parent, kAXTitleAttribute),
                        str((__bridge AXUIElementRef)parent,
                            kAXDescriptionAttribute)];
    }
  }
  if (includeChildren) {
    for (id child in tree(el, 0)) {
      AXUIElementRef element = (__bridge AXUIElementRef)child;
      [out appendFormat:@" %@ %@ %@", str(element, kAXTitleAttribute),
                        str(element, kAXDescriptionAttribute),
                        str(element, kAXValueAttribute)];
    }
  }
  return out;
}
static NSString *collapseAXWhitespace(NSString *value) {
  if (![value isKindOfClass:NSString.class] || !value.length) return @"";
  NSCharacterSet *ws = NSCharacterSet.whitespaceAndNewlineCharacterSet;
  NSMutableArray *parts = [NSMutableArray array];
  for (NSString *part in [value componentsSeparatedByCharactersInSet:ws]) {
    if (part.length) [parts addObject:part];
  }
  return [parts componentsJoinedByString:@" "];
}
static bool webSearchButtonMatches(NSString *label, NSString *nativeLabel,
                                   CGRect target, CGRect button) {
  return [label isKindOfClass:NSString.class] &&
         [@[@"全服搜索", @"搜索", @"查询"] containsObject:label] &&
         [collapseAXWhitespace(nativeLabel) isEqual:label] &&
         !CGRectIsEmpty(button) &&
         CGRectContainsRect(CGRectInset(target, -2, -2), button) &&
         CGRectContainsRect(CGRectInset(button, -2, -2), target);
}
static NSDictionary *lastTargetDiagnostic = nil;
static bool detailTabNodeMatches(AXUIElementRef element, NSString *name,
                                 CGRect target) {
  NSValue *frame = bounds(element);
  if (!frame) return false;
  CGRect rect = NSRectToCGRect(frame.rectValue);
  if (CGRectIsEmpty(rect) || !CGRectContainsRect(CGRectInset(target, -4, -4), rect))
    return false;
  return [collapseAXWhitespace(str(element, kAXTitleAttribute)) isEqual:name] ||
         [collapseAXWhitespace(str(element, kAXDescriptionAttribute)) isEqual:name] ||
         [collapseAXWhitespace(str(element, kAXValueAttribute)) isEqual:name];
}
static bool uniqueControlInWebArea(AXUIElementRef hit, id area, NSString *role,
                                  bool (^matchesControl)(AXUIElementRef), double deadline) {
  id hitArea = findParentWithRole(hit, @"AXWebArea", 14);
  if (!hitArea || ![hitArea isEqual:area]) return false;
  NSMutableArray *pending = [NSMutableArray arrayWithObject:area];
  NSUInteger matches = 0;
  while (pending.count) {
    if (monotonicMs() >= deadline || check()) return false;
    id current = pending.lastObject;
    [pending removeLastObject];
    AXUIElementRef node = (__bridge AXUIElementRef)current;
    if ([str(node, kAXRoleAttribute) isEqual:role]) {
      if (matchesControl(node) && ++matches > 1) return false;
      continue;
    }
    NSArray *children = attr(node, kAXChildrenAttribute);
    if (![children isKindOfClass:NSArray.class]) continue;
    if (children.count + pending.count > 1800) return false;
    [pending addObjectsFromArray:children];
  }
  return matches == 1;
}
static bool detailTabInWebArea(AXUIElementRef group, id area, NSString *name,
                               CGRect target, double deadline) {
  return uniqueControlInWebArea(group, area, @"AXStaticText", ^bool(AXUIElementRef node) {
    return detailTabNodeMatches(node, name, target);
  }, deadline);
}
static bool webSearchButtonAtHit(AXUIElementRef hit, id area, NSString *label,
                                 CGRect target) {
  // Chrome can expose the click's nested text as the hit instead of the button.
  id button = findParentWithRole(hit, @"AXButton", 3);
  AXUIElementRef element = (__bridge AXUIElementRef)button;
  bool sameArea = button && [findParentWithRole(element, @"AXWebArea", 14) isEqual:area];
  NSValue *value = sameArea ? bounds(element) : nil;
  NSString *title = sameArea ? str(element, kAXTitleAttribute) : @"";
  CGRect frame = value ? NSRectToCGRect(value.rectValue) : CGRectZero;
  if (value && webSearchButtonMatches(label, title, target, frame)) return true;
  // During an in-page scroll Chromium can temporarily give hit ownership to its
  // web area. A unique button in that same area must still prove the original box.
  if ([(__bridge id)hit isEqual:area] &&
      uniqueControlInWebArea(hit, area, @"AXButton", ^bool(AXUIElementRef candidate) {
        NSString *name = str(candidate, kAXTitleAttribute);
        if (![collapseAXWhitespace(name) isEqual:label]) return false;
        NSValue *box = bounds(candidate);
        return box && webSearchButtonMatches(label, name, target, NSRectToCGRect(box.rectValue));
      }, monotonicMs() + MIN(275., proofDeadline - NSDate.date.timeIntervalSince1970 * 1000)))
    return true;
  lastTargetDiagnostic = @{
    @"phase" : @"web-refresh-control-unverified",
    @"hitRole" : str(hit, kAXRoleAttribute),
    @"buttonInExpectedWebArea" : @(sameArea),
    @"labelMatches" : @([collapseAXWhitespace(title) isEqual:label]),
    @"target" : @[@(target.origin.x), @(target.origin.y), @(target.size.width), @(target.size.height)],
    @"nativeButton" : @[@(frame.origin.x), @(frame.origin.y), @(frame.size.width), @(frame.size.height)],
  };
  return false;
}
static bool canRecheckWebRefresh(NSString *kind, NSString *error, bool posted) {
  return !posted && [kind isEqual:@"refresh-list"] &&
         [error isEqual:@"native-query-semantic-mismatch"];
}
static bool scrollBoundsMatchExpected(NSValue *candidate, CGRect expected,
                                      CGRect content, double delta) {
  if (!candidate) return false;
  CGRect cand = NSRectToCGRect(candidate.rectValue);
  if (CGRectIntersectsRect(cand, expected)) return true;
  if (cand.size.width <= 0 || expected.size.width <= 0) return false;
  bool horizontalOverlap =
      CGRectGetMaxX(cand) > CGRectGetMinX(expected) - 2 &&
      CGRectGetMinX(cand) < CGRectGetMaxX(expected) + 2 &&
      fabs(cand.size.width - expected.size.width) <=
          MAX(12.0, expected.size.width * 0.25);
  if (!horizontalOverlap) return false;
  // Chromium macOS AX clamps off-screen elements to the content edge (h <= 2)
  // while keeping accurate horizontal x/width geometry and AX label/role.
  if (delta > 0 && CGRectGetMaxY(expected) > CGRectGetMaxY(content) &&
      cand.size.height <= 2 &&
      fabs(CGRectGetMaxY(cand) - CGRectGetMaxY(content)) <= 4)
    return true;
  if (delta < 0 && CGRectGetMinY(expected) < CGRectGetMinY(content) &&
      cand.size.height <= 2 &&
      fabs(CGRectGetMinY(cand) - CGRectGetMinY(content)) <= 4)
    return true;
  return false;
}
static bool webRowThumbMatches(AXUIElementRef el, NSArray *hints, CGRect rowExpected,
                               CGRect content, bool forScroll, double delta) {
  if (![hints isKindOfClass:NSArray.class] || hints.count < 2 || CGRectIsEmpty(rowExpected))
    return false;
  AXUIElementRef row =
      [str(el, kAXRoleAttribute) isEqual:@"AXRow"]
          ? el
          : (__bridge AXUIElementRef)findParentWithRole(el, @"AXRow", 14);
  if (!row) return false;
  NSValue *rowBounds = bounds(row);
  if (forScroll) {
    if (!scrollBoundsMatchExpected(rowBounds, rowExpected, content, delta))
      return false;
  } else {
    CGRect rb = rowBounds ? NSRectToCGRect(rowBounds.rectValue) : CGRectNull;
    if (CGRectIsNull(rb) || CGRectIsEmpty(rb)) {
      // Chromium sometimes exposes the data cells' frames on a virtual AX row
      // without a frame of its own.
      NSArray *children = attr(row, kAXChildrenAttribute);
      if (![children isKindOfClass:NSArray.class] || children.count > 50) return false;
      for (id child in children) {
        AXUIElementRef ref = (__bridge AXUIElementRef)child;
        if (![str(ref, kAXRoleAttribute) isEqual:@"AXCell"]) continue;
        NSValue *cell = bounds(ref);
        if (cell) rb = CGRectUnion(rb, NSRectToCGRect(cell.rectValue));
      }
    }
    if (!CGRectIntersectsRect(rb, rowExpected) ||
        fabs(rb.origin.y - rowExpected.origin.y) > 16 ||
        fabs(rb.size.height - rowExpected.size.height) > 16) {
      lastTargetDiagnostic = @{
        @"phase" : @"avatar-row-geometry",
        @"hitRole" : str(el, kAXRoleAttribute),
        @"rowHeight" : @(CGRectIsNull(rb) ? 0 : rb.size.height),
        @"expectedHeight" : @(rowExpected.size.height),
        @"verticalOffset" : @(CGRectIsNull(rb) ? 0 : rb.origin.y - rowExpected.origin.y),
      };
      return false;
    }
  }
  NSString *rowText =
      collapseAXWhitespace(appendNodeText(row, @"", false, false, true));
  NSUInteger checked = 0;
  for (id item in hints) {
    if (![item isKindOfClass:NSString.class]) continue;
    NSString *hint = collapseAXWhitespace((NSString *)item);
    if (!hint.length) continue;
    if ([rowText rangeOfString:hint].location == NSNotFound) {
      if (!forScroll)
        lastTargetDiagnostic = @{
          @"phase" : @"avatar-row-text",
          @"hitRole" : str(el, kAXRoleAttribute),
          @"matchedHints" : @(checked),
          @"hintCount" : @(hints.count),
        };
      return false;
    }
    checked++;
  }
  return checked >= 2;
}
static bool webAvatarAtPoint(id area, CGPoint point, CGRect avatarExpected,
                             CGRect rowExpected, CGRect content, NSArray *hints,
                             double deadline) {
  NSMutableArray *pending = [NSMutableArray arrayWithObject:area];
  NSUInteger imageMatches = 0, cellMatches = 0;
  for (int visited = 0; pending.count > 0; visited++) {
    if (visited >= 900 || monotonicMs() >= deadline || check()) return false;
    id retained = pending.lastObject;
    [pending removeLastObject];
    AXUIElementRef node = (__bridge AXUIElementRef)retained;
    double remaining = deadline - monotonicMs();
    if (remaining <= 0 ||
        AXUIElementSetMessagingTimeout(node, (float)(remaining / 1000)) != kAXErrorSuccess)
      return false;
    NSValue *frame = bounds(node);
    CGRect box = frame ? NSRectToCGRect(frame.rectValue) : CGRectNull;
    if (frame && !CGRectIsEmpty(box) &&
        !CGRectIntersectsRect(box, CGRectInset(rowExpected, -4, -4)))
      continue;
    NSString *role = str(node, kAXRoleAttribute);
    if ([role isEqual:@"AXImage"] && frame &&
        CGRectContainsPoint(box, point) &&
        CGRectContainsRect(CGRectInset(avatarExpected, -4, -4), box) &&
        webRowThumbMatches(node, hints, rowExpected, content, false, 0)) {
      if (++imageMatches > 1) return false;
    }
    NSArray *children = attr(node, kAXChildrenAttribute);
    if (![children isKindOfClass:NSArray.class]) continue;
    if ([role isEqual:@"AXRow"]) {
      // Virtualized Chromium tables may expose the thumbnail cell but omit its
      // image from macOS accessibility. Verify the row and its first data cell.
      for (id child in children) {
        AXUIElementRef cell = (__bridge AXUIElementRef)child;
        if (![str(cell, kAXRoleAttribute) isEqual:@"AXCell"]) continue;
        NSValue *cellBounds = bounds(cell);
        CGRect cb = cellBounds ? NSRectToCGRect(cellBounds.rectValue) : CGRectNull;
        if (CGRectContainsPoint(cb, point) &&
            CGRectContainsRect(CGRectInset(cb, -4, -4), avatarExpected) &&
            webRowThumbMatches(node, hints, rowExpected, content, false, 0))
          cellMatches++;
        break;
      }
    }
    if (children.count > 350 || pending.count + children.count > 900) return false;
    [pending addObjectsFromArray:children];
  }
  return (imageMatches == 1 || cellMatches == 1) && monotonicMs() < deadline;
}
static bool sameFrameEdges(CGRect a, CGRect b, double tolerance) {
  return fabs(CGRectGetMinX(a) - CGRectGetMinX(b)) <= tolerance &&
         fabs(CGRectGetMaxX(a) - CGRectGetMaxX(b)) <= tolerance &&
         fabs(CGRectGetMinY(a) - CGRectGetMinY(b)) <= tolerance &&
         fabs(CGRectGetMaxY(a) - CGRectGetMaxY(b)) <= tolerance;
}
static NSString *entryPortraitSource(id proof, NSDictionary *target) {
  if (![target[@"kind"] isEqual:@"detail-entry"] ||
      ![proof isKindOfClass:NSDictionary.class]) return nil;
  NSString *prefix = [target[@"section"] isEqual:@"pet"] ? @"pets/small"
                     : [target[@"section"] isEqual:@"mount"] ? @"riders" : nil;
  if (!prefix) return nil;
  NSString *pattern = [NSString stringWithFormat:
      @"^https://cbg-xyq\\.res\\.netease\\.com/images/%@/[0-9]+\\.gif$", prefix];
  NSString *source = proof[@"src"];
  if (![source isKindOfClass:NSString.class] ||
      [source rangeOfString:pattern
                   options:NSRegularExpressionSearch].location == NSNotFound ||
      ![proof[@"index"] isKindOfClass:NSNumber.class] ||
      ![proof[@"index"] isEqual:target[@"index"]]) return nil;
  return source;
}
static NSString *equipmentIconSource(id proof, NSDictionary *target) {
  if (![target[@"kind"] isEqual:@"inspect-item"] || ![proof isKindOfClass:NSDictionary.class])
    return nil;
  NSString *modelId = target[@"modelId"], *source = proof[@"src"];
  if (![modelId isKindOfClass:NSString.class] ||
      [modelId rangeOfString:@"^[0-9]+$" options:NSRegularExpressionSearch].location == NSNotFound ||
      ![proof[@"modelId"] isEqual:modelId] || ![proof[@"name"] isEqual:target[@"name"]] ||
      ![source isKindOfClass:NSString.class])
    return nil;
  NSString *equip = [NSString stringWithFormat:@"https://cbg-xyq.res.netease.com/images/equip/small/%@.gif", modelId];
  NSString *artifact = [NSString stringWithFormat:@"https://cbg-xyq.res.netease.com/images/fabao_new2/%@.png", modelId];
  return [source isEqual:equip] || [source isEqual:artifact] ? source : nil;
}
static bool officialDetailImage(AXUIElementRef element, NSString *source) {
  if (![str(element, kAXRoleAttribute) isEqual:@"AXImage"]) return false;
  NSString *visibleSource = str(element, CFSTR("AXURL"));
  return !visibleSource.length || [visibleSource isEqual:source];
}
static NSString *officialDetailImageContainer(NSDictionary *target) {
  if ([target[@"kind"] isEqual:@"detail-entry"] && [target[@"section"] isEqual:@"child"])
    return @"RoleChilds";
  if ([target[@"kind"] isEqual:@"inspect-item"] && [target[@"location"] isEqual:@"jinjie_skill_grid"])
    return @"jinjie_skill_grid";
  if ([target[@"kind"] isEqual:@"inspect-item"] && [target[@"location"] isEqual:@"child_skill_table"] &&
      [target[@"childSkill"] isKindOfClass:NSDictionary.class] &&
      [target[@"childSkill"][@"childIndex"] isKindOfClass:NSNumber.class] &&
      [target[@"childSkill"][@"childIndex"] integerValue] >= 0 &&
      [target[@"childSkill"][@"token"] isKindOfClass:NSString.class] &&
      [[NSUUID alloc] initWithUUIDString:target[@"childSkill"][@"token"]])
    return @"child_skill_table";
  if ([target[@"kind"] isEqual:@"inspect-item"] && [target[@"location"] isEqual:@"RolePetShipin"] &&
      [target[@"modelId"] isKindOfClass:NSString.class] &&
      [target[@"modelId"] rangeOfString:@"^[0-9]+$" options:NSRegularExpressionSearch].location != NSNotFound)
    return @"RolePetShipin";
  return nil;
}
static NSValue *officialDetailImageFrameInContainer(AXUIElementRef element, NSString *container) {
  if (!container || ![str(element, kAXRoleAttribute) isEqual:@"AXImage"]) return nil;
  id parent = attr(element, kAXParentAttribute);
  for (int depth = 0; parent && depth < 8; depth++) {
    AXUIElementRef node = (__bridge AXUIElementRef)parent;
    if ([str(node, CFSTR("AXDOMIdentifier")) isEqual:container])
      return bounds(element);
    parent = attr(node, kAXParentAttribute);
  }
  return nil;
}
static bool officialDetailImageMatches(AXUIElementRef element, NSDictionary *target,
                               CGRect expected, CGRect content, NSString *source) {
  NSString *container = officialDetailImageContainer(target);
  NSValue *frame = source
      ? (officialDetailImage(element, source) ? bounds(element) : nil)
      : officialDetailImageFrameInContainer(element, container);
  CGRect visible = frame ? CGRectIntersection(NSRectToCGRect(frame.rectValue), content)
                         : CGRectNull;
  if (CGRectIsEmpty(visible)) return false;
  if (([container isEqual:@"jinjie_skill_grid"] || [container isEqual:@"RolePetShipin"]) &&
      expected.size.width <= 8 && expected.size.height <= 8)
    return CGRectContainsRect(visible, expected);
  return sameFrameEdges(visible, expected, 4);
}
static bool officialDetailImageInGroup(AXUIElementRef hit, id area, id window,
                               NSDictionary *target, CGRect expected, CGRect content,
                               NSString *source, double deadline) {
  id web = findParentWithRole(hit, @"AXWebArea", 12);
  id hitWindow = findParentWithRole(hit, @"AXWindow", 18);
  if ((!web || !CFEqual((__bridge CFTypeRef)web, (__bridge CFTypeRef)area)) &&
      (!hitWindow || !CFEqual((__bridge CFTypeRef)hitWindow, (__bridge CFTypeRef)window)))
    return false;
  NSMutableArray *pending = [NSMutableArray arrayWithObject:area];
  NSInteger matches = 0;
  for (NSUInteger index = 0; index < pending.count; index++) {
    if (monotonicMs() >= deadline) return false;
    AXUIElementRef node = (__bridge AXUIElementRef)pending[index];
    if (officialDetailImageMatches(node, target, expected, content, source)) {
      if (++matches > 1) return false;
      continue;
    }
    NSArray *children = attr(node, kAXChildrenAttribute);
    if ([children isKindOfClass:NSArray.class]) {
      if (children.count + pending.count > 2400) return false;
      [pending addObjectsFromArray:children];
    }
  }
  return matches == 1;
}
static bool scrollNodeMatches(AXUIElementRef el, NSDictionary *toward,
                            NSDictionary *observed, CGRect expected,
                            CGRect rowExpected, CGRect content, double delta,
                            bool modernDetail) {
  NSString *targetKind = toward[@"kind"];
  NSCharacterSet *ws = NSCharacterSet.whitespaceAndNewlineCharacterSet;
  bool semantic = false;
  if ([targetKind isEqual:@"listing-detail"]) {
    semantic = legacyDetailLinkMatches(el, toward[@"serverId"], toward[@"eid"]);
    if (semantic) {
      if (scrollBoundsMatchExpected(bounds(el), expected, content, delta))
        return true;
      id row = findParentWithRole(el, @"AXRow", 6);
      NSValue *rowBounds = row ? bounds((__bridge AXUIElementRef)row) : nil;
      return scrollBoundsMatchExpected(rowBounds, expected, content, delta);
    }
    if ([observed[@"hasThumb"] boolValue] &&
        [str(el, kAXRoleAttribute) isEqual:@"AXRow"])
      return webRowThumbMatches(el, observed[@"rowHints"],
                                rowExpected, content, true, delta);
    return false;
  } else if ([@[
               @"detail-tab", @"detail-subtab", @"detail-entry", @"inspect-item"
             ] containsObject:targetKind]) {
    NSString *targetName = toward[@"name"];
    semantic = [str(el, kAXTitleAttribute) isEqual:targetName] ||
               [str(el, kAXDescriptionAttribute) isEqual:targetName] ||
               [str(el, kAXValueAttribute) isEqual:targetName];
    if (semantic && [targetKind isEqual:@"detail-tab"] &&
        [str(el, kAXRoleAttribute) isEqual:@"AXStaticText"]) {
      NSValue *frame = bounds(el);
      CGRect label = frame ? NSRectToCGRect(frame.rectValue) : CGRectNull;
      // Off-screen tab text can be narrower than the clickable LI and
      // clipped to the visible content edge.
      bool horizontal = frame && CGRectGetWidth(label) > 0 &&
                        CGRectGetMinX(label) >= CGRectGetMinX(expected) - 4 &&
                        CGRectGetMaxX(label) <= CGRectGetMaxX(expected) + 4;
      if (horizontal && CGRectGetHeight(label) <= 2 &&
          ((delta < 0 && CGRectGetMinY(expected) < CGRectGetMinY(content) &&
            fabs(CGRectGetMinY(label) - CGRectGetMinY(content)) <= 4) ||
           (delta > 0 && CGRectGetMaxY(expected) > CGRectGetMaxY(content) &&
            fabs(CGRectGetMaxY(label) - CGRectGetMaxY(content)) <= 4)))
        return true;
    }
    if (!semantic) {
      NSValue *scopedImageFrame = modernDetail
          ? officialDetailImageFrameInContainer(el, officialDetailImageContainer(toward)) : nil;
      if (scopedImageFrame) {
        CGRect frame = NSRectToCGRect(scopedImageFrame.rectValue);
        return fabs(CGRectGetMinX(frame) - CGRectGetMinX(expected)) <= 4 &&
               fabs(CGRectGetWidth(frame) - CGRectGetWidth(expected)) <= 4 &&
               scrollBoundsMatchExpected(scopedImageFrame, expected, content, delta);
      }
      NSString *source = entryPortraitSource(observed[@"entryPortrait"], toward) ?:
                         equipmentIconSource(observed[@"equipmentIcon"], toward);
      if (source && officialDetailImage(el, source)) {
        NSValue *frame = bounds(el);
        if (frame) {
          CGRect clipped = NSRectToCGRect(frame.rectValue);
          return fabs(CGRectGetMinX(clipped) - CGRectGetMinX(expected)) <= 4 &&
                 fabs(CGRectGetWidth(clipped) - CGRectGetWidth(expected)) <= 4 &&
                 scrollBoundsMatchExpected(frame, expected, content, delta);
        }
      }
    }
  } else if ([@[ @"market-field", @"query-field" ] containsObject:targetKind])
    semantic = [str(el, CFSTR("AXDOMIdentifier")) isEqual:toward[@"field"]];
  else if ([targetKind isEqual:@"next-page"])
    semantic = [[str(el, kAXTitleAttribute) stringByTrimmingCharactersInSet:ws]
                   isEqual:@"下一页"] ||
               [[str(el, kAXDescriptionAttribute)
                   stringByTrimmingCharactersInSet:ws] isEqual:@"下一页"] ||
               [[str(el, kAXValueAttribute) stringByTrimmingCharactersInSet:ws]
                   isEqual:@"下一页"];
  else if ([@[ @"jump-page", @"market-page" ] containsObject:targetKind]) {
    NSString *pageText = [toward[@"page"] stringValue];
    semantic = [[str(el, kAXTitleAttribute) stringByTrimmingCharactersInSet:ws]
                   isEqual:pageText] ||
               [[str(el, kAXDescriptionAttribute)
                   stringByTrimmingCharactersInSet:ws] isEqual:pageText] ||
               [[str(el, kAXValueAttribute) stringByTrimmingCharactersInSet:ws]
                   isEqual:pageText];
  } else if ([targetKind isEqual:@"market-reset"])
    semantic = [str(el, CFSTR("AXDOMIdentifier")) isEqual:@"reset_all"];
  else if ([targetKind isEqual:@"market-reset-server"])
    semantic =
        [str(el, CFSTR("AXDOMIdentifier")) isEqual:@"btn_reset_user_server"];
  else if ([targetKind isEqual:@"market-submit"]) {
    NSString *identifier = str(el, CFSTR("AXDOMIdentifier"));
    semantic = [identifier isEqual:observed[@"controlId"]] &&
               [identifier hasPrefix:@"btn_"];
  } else {
    NSString *expectedLabel = collapseAXWhitespace(observed[@"label"]);
    if (expectedLabel.length > 0) {
      NSString *t = collapseAXWhitespace(str(el, kAXTitleAttribute));
      if ([t isEqual:expectedLabel]) {
        semantic = true;
      } else {
        NSString *d = collapseAXWhitespace(str(el, kAXDescriptionAttribute));
        if ([d isEqual:expectedLabel]) {
          semantic = true;
        } else {
          NSString *v = collapseAXWhitespace(str(el, kAXValueAttribute));
          semantic = [v isEqual:expectedLabel];
        }
      }
    }
  }
  return scrollBoundsMatchExpected(semantic ? bounds(el) : nil, expected,
                                   content, delta);
}
static NSDictionary *lastScrollDiagnostic = nil;
static NSDictionary *scrollAnchorRecovery = nil;
static bool verifiedChromeScrollPoint(CGPoint point, pid_t pid, id area) {
  AXUIElementRef hit = NULL, system = AXUIElementCreateSystemWide();
  AXError result = AXUIElementCopyElementAtPosition(system, point.x, point.y, &hit);
  CFRelease(system);
  if (!hit) return false;
  pid_t owner = 0;
  AXUIElementGetPid(hit, &owner);
  id web = owner == pid ? findParentWithRole(hit, @"AXWebArea", 16) : nil;
  CFRelease(hit);
  return result == kAXErrorSuccess && web && CFEqual((__bridge CFTypeRef)web, (__bridge CFTypeRef)area);
}
static bool isWebRoleList(NSURLComponents *url) {
  if (![url.scheme isEqual:@"https"] || ![url.host isEqual:@"xyq.cbg.163.com"] ||
      ![url.path isEqual:@"/web/advance/search"]) return false;
  NSUInteger roleQueries = 0;
  for (NSURLQueryItem *item in url.queryItems)
    if ([item.name isEqual:@"search_type"]) {
      if (![item.value isEqual:@"overall_search_role"]) return false;
      roleQueries++;
    }
  return roleQueries == 1;
}
static double roleListScrollDistance(NSURLComponents *url, NSDictionary *toward,
                                     NSDictionary *observed, CGRect expected,
                                     CGRect row, CGRect content, double requested) {
  if (![observed[@"rootRoleList"] isEqual:@YES] || !isWebRoleList(url) ||
      CGRectIsEmpty(expected) || CGRectGetMinX(expected) < CGRectGetMinX(content) ||
      CGRectGetMaxX(expected) > CGRectGetMaxX(content)) return 0;
  if ([toward[@"kind"] isEqual:@"listing-detail"]) {
    NSArray *hints = observed[@"rowHints"];
    CGPoint center = CGPointMake(CGRectGetMidX(expected), CGRectGetMidY(expected));
    if (![observed[@"hasThumb"] boolValue] || ![hints isKindOfClass:NSArray.class] ||
        hints.count < 2 || CGRectIsEmpty(row) ||
        !CGRectContainsPoint(CGRectInset(row, -2, -2), center)) return 0;
  } else if (![toward[@"kind"] isEqual:@"refresh-list"]) return 0;
  if (!((requested < 0 && CGRectGetMaxY(expected) <= CGRectGetMinY(content)) ||
        (requested > 0 && CGRectGetMinY(expected) >= CGRectGetMaxY(content)))) return 0;
  // Expose more of this list only. The actual control still needs fresh DOM
  // hit testing and native verification before any click can be sent.
  double distance = fabs(CGRectGetMidY(expected) - CGRectGetMidY(content));
  return copysign(MIN(fabs(requested), MIN(distance, content.size.height)), requested);
}
static NSInteger countWebAreaScrollMatches(id root, NSDictionary *toward,
                                           NSDictionary *observed,
                                           CGRect expected, CGRect rowExpected,
                                           CGRect content, double delta,
                                           bool modernDetail, double deadline) {
  if (!root) return 0;
  // Use directional DFS, prioritizing layout containers intersecting expected
  // or spanning past the viewport edge so tables/footers don't exhaust budget.
  NSMutableArray *stack = [NSMutableArray arrayWithObject:root];
  NSMutableArray *depths = [NSMutableArray arrayWithObject:@0];
  NSInteger matches = 0;
  int budget = 25000;
  int steps = 0;
  int visited = 0;
  int maxDepth = 0;
  NSString *expectedLabel = collapseAXWhitespace(observed[@"label"]);
  NSMutableArray *labelHits = [NSMutableArray array];
  CGRect targetBox = CGRectInset(expected, -24, -24);
  double t0 = monotonicMs();
  while (stack.count > 0) {
    if ((steps++ & 63) == 0 && (check() || monotonicMs() >= deadline)) break;
    id node = [stack lastObject];
    [stack removeLastObject];
    int depth = [[depths lastObject] intValue];
    [depths removeLastObject];
    visited++;
    if (depth > maxDepth) maxDepth = depth;
    AXUIElementRef el = (__bridge AXUIElementRef)node;
    if (scrollNodeMatches(el, toward, observed, expected, rowExpected, content,
                          delta, modernDetail)) {
      matches++;
      break;
    }
    if (expectedLabel.length > 0 && labelHits.count < 3) {
      NSString *t = collapseAXWhitespace(str(el, kAXTitleAttribute));
      NSString *d = collapseAXWhitespace(str(el, kAXDescriptionAttribute));
      NSString *v = collapseAXWhitespace(str(el, kAXValueAttribute));
      if ([t containsString:expectedLabel] || [d containsString:expectedLabel] ||
          [v containsString:expectedLabel]) {
        NSValue *b = bounds(el);
        CGRect r = b ? NSRectToCGRect(b.rectValue) : CGRectZero;
        [labelHits addObject:@{
          @"role" : str(el, kAXRoleAttribute),
          @"title" : t,
          @"desc" : d,
          @"value" : v,
          @"hasBounds" : @(b != nil),
          @"rect" : @{
            @"x" : @(r.origin.x),
            @"y" : @(r.origin.y),
            @"w" : @(r.size.width),
            @"h" : @(r.size.height),
          },
        }];
      }
    }
    if (depth >= 48 || budget <= 0) continue;
    NSArray *children = attr(el, kAXChildrenAttribute);
    if (![children isKindOfClass:NSArray.class]) continue;
    NSUInteger count = children.count;
    NSUInteger cap = MIN(count, (NSUInteger)600);
    NSUInteger start = delta > 0 ? count - cap : 0;
    NSMutableArray *ordered = [NSMutableArray arrayWithCapacity:cap];
    if (delta > 0) {
      for (NSUInteger i = start; i < count && budget > 0; i++, budget--) {
        [ordered addObject:children[i]];
      }
    } else {
      for (NSUInteger i = cap; i > 0 && budget > 0; i--, budget--) {
        [ordered addObject:children[start + i - 1]];
      }
    }
    if (depth <= 12 && ordered.count <= 256) {
      NSMutableArray *priority = [NSMutableArray arrayWithCapacity:ordered.count];
      NSMutableArray *deferred = [NSMutableArray arrayWithCapacity:ordered.count];
      for (id child in ordered) {
        NSValue *childBounds = bounds((__bridge AXUIElementRef)child);
        CGRect rect =
            childBounds ? NSRectToCGRect(childBounds.rectValue) : CGRectZero;
        bool clippedEdge =
            (delta > 0 && CGRectGetMaxY(rect) >= CGRectGetMaxY(content) - 4) ||
            (delta < 0 && CGRectGetMinY(rect) <= CGRectGetMinY(content) + 4);
        if (!childBounds || CGRectIsEmpty(rect) ||
            CGRectIntersectsRect(rect, targetBox) || clippedEdge) {
          [priority addObject:child];
        } else {
          [deferred addObject:child];
        }
      }
      for (id child in deferred) {
        [stack addObject:child];
        [depths addObject:@(depth + 1)];
      }
      for (id child in priority) {
        [stack addObject:child];
        [depths addObject:@(depth + 1)];
      }
    } else {
      for (id child in ordered) {
        [stack addObject:child];
        [depths addObject:@(depth + 1)];
      }
    }
  }
  if (!matches) {
    lastScrollDiagnostic = @{
      @"visited" : @(visited),
      @"maxDepth" : @(maxDepth),
      @"elapsedMs" : @(monotonicMs() - t0),
      @"timedOut" : @(monotonicMs() >= deadline),
      @"label" : expectedLabel,
      @"expected" : @{
        @"x" : @(expected.origin.x),
        @"y" : @(expected.origin.y),
        @"w" : @(expected.size.width),
        @"h" : @(expected.size.height),
      },
      @"content" : @{
        @"x" : @(content.origin.x),
        @"y" : @(content.origin.y),
        @"w" : @(content.size.width),
        @"h" : @(content.size.height),
      },
      @"labelHits" : labelHits,
    };
  }
  return matches;
}
static NSString *waitForPageAX(id app, NSString *url, PageAXRead read,
    PageAXGuard guard, PageAXClock clock, void (^pause)(double), double deadline,
    id *verifiedWindow, NSArray **verifiedNodes, id *verifiedArea) {
  NSString *error = nil;
  id role = guardedPageAXRead(app, kAXRoleAttribute, read, guard, clock, deadline, &error, false);
  if (error) return error;
  if (![role isKindOfClass:NSString.class] || ![role isEqual:@"AXApplication"])
    return @"native-application-role-unverified";
  id window = guardedPageAXRead(app, kAXFocusedWindowAttribute, read, guard, clock,
    deadline, &error, false);
  if (error) return error;
  if (!window) return @"chrome-window-unavailable";
  PageAXGuard sameWindow = ^NSString *{
    NSString *failure = nil;
    id current = guardedPageAXRead(app, kAXFocusedWindowAttribute, read, guard, clock,
      deadline, &failure, false);
    if (failure) return failure;
    return current && CFEqual((__bridge CFTypeRef)current, (__bridge CFTypeRef)window) ?
      nil : @"native-page-window-changed";
  };
  while (true) {
    NSMutableArray *nodes = [NSMutableArray new], *areas = [NSMutableArray new];
    int budget = 20000;
    if (!scanPageAX(window, 0, &budget, url, read, sameWindow, clock, deadline,
        nodes, areas, &error)) return error;
    error = sameWindow();
    if (error) return error;
    if (areas.count == 1) {
      *verifiedWindow = window; *verifiedNodes = nodes; *verifiedArea = areas[0];
      return nil;
    }
    // Only a complete scan with zero matches may retry. No input is posted here.
    double remaining = deadline - clock();
    if (remaining <= 0) return @"native-page-url-unverified";
    pause(MIN(10, remaining));
    error = sameWindow();
    if (error) return error;
  }
}
static NSString *waitForTextReadiness(NSDictionary *request, AXUIElementRef target,
    AXUIElementRef app, pid_t expectedPid, CGRect expectedFrame, double deadline,
    bool selecting, NSString **originalValue) {
  do {
    NSString *error = textInputGuard(request, expectedPid);
    if (error) return error;
    if (monotonicMs() >= deadline) break;
    id focused = attr(app, kAXFocusedUIElementAttribute), value = attr(target, kAXValueAttribute);
    NSValue *frame = bounds(target);
    if (!frame || !unchangedTextFrame(expectedFrame, NSRectToCGRect(frame.rectValue)) ||
        ![str(target, kAXRoleAttribute) isEqual:@"AXTextField"])
      return @"native-text-target-changed";
    if (![value isKindOfClass:NSString.class]) return @"native-text-value-unverified";
    if (selecting && ![value isEqual:*originalValue]) return @"native-text-value-changed";
    pid_t focusedPid = 0;
    bool hasFocus = focused && CFGetTypeID((__bridge CFTypeRef)focused) == AXUIElementGetTypeID() &&
      AXUIElementGetPid((__bridge AXUIElementRef)focused, &focusedPid) == kAXErrorSuccess &&
      focusedPid == expectedPid && CFEqual((__bridge CFTypeRef)focused, target);
    bool ready = hasFocus;
    if (hasFocus && selecting) {
      id selected = attr(target, kAXSelectedTextRangeAttribute);
      CFRange range = CFRangeMake(kCFNotFound, 0);
      ready = selected && CFGetTypeID((__bridge CFTypeRef)selected) == AXValueGetTypeID() &&
        AXValueGetType((__bridge AXValueRef)selected) == kAXValueCFRangeType &&
        AXValueGetValue((__bridge AXValueRef)selected, kAXValueCFRangeType, &range) &&
        completeTextSelection(value, range);
    }
    // AX IPC may consume the remaining budget; never accept a stale read.
    error = textInputGuard(request, expectedPid);
    if (error) return error;
    if (monotonicMs() >= deadline) break;
    if (ready) {
      if (!selecting) *originalValue = [value copy];
      return nil;
    }
    usleep(10000);
  } while (monotonicMs() < deadline);
  return selecting ? @"native-text-selection-unverified" : @"native-text-focus-unverified";
}
static void configurePlainTextEvent(CGEventRef event, NSString *text, bool down) {
  if (!event) return;
  // Per-event flags must not inherit Command from the preceding select-all.
  CGEventSetFlags(event, 0);
  if (down) {
    UniChar chars[80];
    [text getCharacters:chars range:NSMakeRange(0, text.length)];
    CGEventKeyboardSetUnicodeString(event, text.length, chars);
  }
}
static NSString *inputText(NSString *text, bool numeric, NSDictionary *request,
    AXUIElementRef target, pid_t expectedPid, CGRect expectedFrame) {
  if (![text isKindOfClass:NSString.class] ||
      text.length > (numeric ? 8 : 80) ||
      [text rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet]
              .location != NSNotFound ||
      (numeric &&
       [text rangeOfCharacterFromSet:NSCharacterSet.decimalDigitCharacterSet
                                         .invertedSet]
               .location != NSNotFound))
    return @"input-text-not-allowed";
  if (!target) return @"native-text-target-unavailable";
  AXUIElementRef app = AXUIElementCreateApplication(expectedPid);
  if (!app) return @"native-text-application-unavailable";
  // Local read-message timeouts do not write AX attributes or selection state.
  if (AXUIElementSetMessagingTimeout(app, 0.1) != kAXErrorSuccess ||
      AXUIElementSetMessagingTimeout(target, 0.1) != kAXErrorSuccess) {
    CFRelease(app);
    return @"native-text-read-timeout-unavailable";
  }
  double deadline = monotonicMs() + 700;
  NSString *originalValue = nil;
  NSString *error = waitForTextReadiness(request, target, app, expectedPid, expectedFrame,
    deadline, false, &originalValue);
  if (!error) error = textInputGuard(request, expectedPid);
  if (!error) error = key(0, kCGEventFlagMaskCommand);
  if (!error) error = waitForTextReadiness(request, target, app, expectedPid, expectedFrame,
    deadline, true, &originalValue);
  CFRelease(app);
  if (!error) error = textInputGuard(request, expectedPid);
  if (error)
    return error;
  if (text.length == 0) return key(51, 0); // Backspace clears only the confirmed full selection.
  CGEventRef event = CGEventCreateKeyboardEvent(NULL, 0, true);
  configurePlainTextEvent(event, text, true);
  error = post(event);
  CGEventRef up = CGEventCreateKeyboardEvent(NULL, 0, false);
  configurePlainTextEvent(up, text, false);
  CGEventSetIntegerValueField(up, kCGEventSourceUserData, marker);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(up);
  return error;
}
static NSString *validateAndExecute(NSDictionary *request) {
#ifdef CBG_INPUT_TEST_MONITOR
  return @"startup-test-input-disabled";
#endif
  NSString *activityError = activityFailure(request[@"plan"][@"activity"]);
  if (activityError) return activityError;
  if (!authorityMatches(request))
    return @"stale-native-dispatch-generation";
  NSString *error = check();
  if (error)
    return error;
  NSDictionary *plan = request[@"plan"], *proof = request[@"proof"],
               *target = plan[@"target"], *r = proof[@"rect"],
               *v = proof[@"viewport"];
  if (![plan isKindOfClass:NSDictionary.class] ||
      ![proof isKindOfClass:NSDictionary.class] ||
      ![target isKindOfClass:NSDictionary.class] ||
      ![r isKindOfClass:NSDictionary.class] ||
      ![v isKindOfClass:NSDictionary.class])
    return @"invalid-target-proof";
  if ([target[@"kind"] isEqual:@"query-field"] && !queryFieldValueAllowed(target[@"field"], target[@"value"]))
    return @"native-query-field-value-not-allowed";
  if (![plan[@"actionId"] isEqual:proof[@"actionId"]] ||
      ![plan[@"pageId"] isEqual:proof[@"pageId"]] ||
      ![plan[@"pageGeneration"] isEqual:proof[@"pageGeneration"]] ||
      ![target isEqual:proof[@"semantic"]] || ![proof[@"hit"] boolValue])
    return @"proof-plan-mismatch";
  double age = NSDate.date.timeIntervalSince1970 * 1000 -
               [proof[@"sampledAt"] doubleValue];
  if (age < 0 || age > 1500)
    return @"stale-target-proof";
  proofDeadline = [proof[@"sampledAt"] doubleValue] + 1500;
  NSURLComponents *url = [NSURLComponents componentsWithString:proof[@"url"]];
  if (![url.scheme isEqual:@"https"] ||
      ![url.host isEqual:@"xyq.cbg.163.com"] || url.user || url.password)
    return @"wrong-page-origin";
  double x = [r[@"x"] doubleValue], y = [r[@"y"] doubleValue],
         w = [r[@"width"] doubleValue], h = [r[@"height"] doubleValue],
         vw = [v[@"width"] doubleValue], vh = [v[@"height"] doubleValue];
  if (!isfinite(x + y + w + h + vw + vh) || w <= 0 || h <= 0 || vw <= 0 ||
      vh <= 0 || x < 0 || y < 0 || x + w > vw || y + h > vh ||
      [v[@"scale"] doubleValue] != 1)
    return @"invalid-coordinate-space";
  pid_t pid =
      NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
  id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
  double readinessDeadline = monotonicMs() + MIN(700,
    proofDeadline - NSDate.date.timeIntervalSince1970 * 1000);
  PageAXRead read = ^id(id element, CFStringRef attribute, double timeout, AXError *status) {
    if (!element || CFGetTypeID((__bridge CFTypeRef)element) != AXUIElementGetTypeID()) {
      *status = kAXErrorInvalidUIElement; return nil;
    }
    AXUIElementRef el = (__bridge AXUIElementRef)element;
    *status = AXUIElementSetMessagingTimeout(el, (float)timeout);
    if (*status != kAXErrorSuccess) return nil;
    CFTypeRef value = NULL;
    *status = AXUIElementCopyAttributeValue(el, attribute, &value);
    return CFBridgingRelease(value);
  };
  id window = nil, area = nil;
  NSArray *nodes = nil;
  // Normal read-only AT handshake, then bounded zero-match readiness sampling.
  // The original proof deadline, activity and focused window never change.
  error = waitForPageAX(app, proof[@"url"], read,
    ^{ return pageInputGuard(request, pid); }, ^{ return monotonicMs(); },
    ^(double ms) { usleep((useconds_t)(ms * 1000)); }, readinessDeadline,
    &window, &nodes, &area);
  if (error) return error;
  NSValue *windowValue = bounds((__bridge AXUIElementRef)window);
  if (!windowValue)
    return @"native-window-frame-unavailable";
  CGRect windowFrame = NSRectToCGRect(windowValue.rectValue);
  NSValue *web = bounds((__bridge AXUIElementRef)area);
  if (!web)
    return @"native-content-frame-unavailable";
  CGRect content =
      CGRectIntersection(NSRectToCGRect(web.rectValue), windowFrame);
  for (id node in nodes) {
    AXUIElementRef el = (__bridge AXUIElementRef)node;
    if (![str(el, kAXRoleAttribute) isEqual:@"AXScrollArea"])
      continue;
    NSValue *candidate = bounds(el);
    if (!candidate)
      continue;
    CGRect rect =
        CGRectIntersection(NSRectToCGRect(candidate.rectValue), windowFrame);
    if (rect.size.width / vw >= 0.5 && rect.size.width / vw <= 3 &&
        fabs(rect.size.width / vw - rect.size.height / vh) <= 0.02 &&
        CGRectIntersectsRect(content, rect)) {
      content = rect;
      break;
    }
  }
  double sx = content.size.width / vw, sy = content.size.height / vh;
  CGRect targetRect;
  if (!mapCssRect(content, CGRectMake(x, y, w, h), vw, vh, &targetRect)) {
    lastTargetDiagnostic = @{
      @"phase" : @"viewport-coordinate-mapping",
      @"viewport" : @[@(vw), @(vh)],
      @"devicePixelRatio" : v[@"dpr"] ?: @0,
      @"chromeWindow" : @[@(windowFrame.origin.x), @(windowFrame.origin.y),
                           @(windowFrame.size.width), @(windowFrame.size.height)],
      @"chromeContent" : @[@(content.origin.x), @(content.origin.y),
                            @(content.size.width), @(content.size.height)],
      @"axisScale" : @[@(sx), @(sy)],
      @"targetCSS" : @[@(x), @(y), @(w), @(h)],
    };
    return @"native-viewport-scale-mismatch";
  }
  CGPoint point =
      CGPointMake(CGRectGetMidX(targetRect), CGRectGetMidY(targetRect));
  CGDirectDisplayID displays[8];
  uint32_t count = 0;
  CGGetDisplaysWithPoint(point, 8, displays, &count);
  if (count != 1)
    return @"native-screen-ambiguous";
  if (!displayAvailable(displays[0])) return @"native-screen-unavailable";
  pthread_mutex_lock(&activityLock); activityDisplay = displays[0]; pthread_mutex_unlock(&activityLock);
  CGRect screen = CGDisplayBounds(displays[0]);
  CGDisplayModeRef displayMode = CGDisplayCopyDisplayMode(displays[0]);
  if (!displayMode) return @"native-screen-mode-unavailable";
  NativeDisplayMode dimensions = {
    CGDisplayModeGetWidth(displayMode), CGDisplayModeGetHeight(displayMode),
    CGDisplayModeGetPixelWidth(displayMode), CGDisplayModeGetPixelHeight(displayMode),
    CGDisplayRotation(displays[0])};
  CGDisplayModeRelease(displayMode);
  // Rotated displays require separate physical validation; do not guess axis mapping.
  if (!isfinite(dimensions.rotation) || fabs(dimensions.rotation) > 0.001)
    return @"native-screen-rotation-unsupported";
  if (!CGRectContainsRect(screen, targetRect) ||
      !displayScaleMatches(screen.size, dimensions, sx, [v[@"dpr"] doubleValue]))
    return @"native-screen-scale-mismatch";
  AXUIElementRef hit = NULL, system = AXUIElementCreateSystemWide();
  AXError status =
      AXUIElementCopyElementAtPosition(system, point.x, point.y, &hit);
  pid_t hitPid = 0;
  if (hit) AXUIElementGetPid(hit, &hitPid);
  NSString *kind = target[@"kind"];
  if ([kind isEqual:@"scroll"] && (!hit || hitPid != pid)) {
    NSMutableDictionary *diagnostic = [@{
      @"phase" : @"scroll-anchor-ax-hit",
      @"css" : @[@(x + w / 2), @(y + h / 2)],
      @"viewport" : @[@(vw), @(vh)],
      @"scale" : @[@(sx), @(sy)],
      @"primary" : @[@(point.x), @(point.y)],
      @"primaryHit" : hit ? @"other-app" : @"unavailable",
      @"chromeContent" : @[@(content.origin.x), @(content.origin.y),
                            @(content.size.width), @(content.size.height)],
    } mutableCopy];
    NSArray *anchors = proof[@"scrollAnchors"];
    if ([anchors isKindOfClass:NSArray.class] && anchors.count <= 4) {
      for (id raw in anchors) {
        if (NSDate.date.timeIntervalSince1970 * 1000 >= proofDeadline) break;
        if (![raw isKindOfClass:NSDictionary.class]) continue;
        NSDictionary *anchor = raw;
        CGRect css = CGRectMake([anchor[@"x"] doubleValue], [anchor[@"y"] doubleValue],
                                [anchor[@"width"] doubleValue], [anchor[@"height"] doubleValue]);
        CGRect frame;
        if (css.size.width != 16 || css.size.height != 16 ||
            !mapCssRect(content, css, vw, vh, &frame) || !CGRectContainsRect(screen, frame))
          continue;
        CGPoint candidate = CGPointMake(CGRectGetMidX(frame), CGRectGetMidY(frame));
        AXUIElementRef candidateHit = NULL;
        AXError candidateStatus =
            AXUIElementCopyElementAtPosition(system, candidate.x, candidate.y, &candidateHit);
        pid_t candidatePid = 0;
        if (candidateHit) AXUIElementGetPid(candidateHit, &candidatePid);
        id candidateArea = candidatePid == pid ? findParentWithRole(candidateHit, @"AXWebArea", 16) : nil;
        if (candidateStatus == kAXErrorSuccess && candidateArea &&
            CFEqual((__bridge CFTypeRef)candidateArea, (__bridge CFTypeRef)area)) {
          if (hit) CFRelease(hit);
          hit = candidateHit;
          hitPid = candidatePid;
          status = candidateStatus;
          targetRect = frame;
          point = candidate;
          diagnostic[@"selected"] = @[@(candidate.x), @(candidate.y)];
          scrollAnchorRecovery = diagnostic;
          break;
        }
        if (candidateHit) CFRelease(candidateHit);
      }
    }
    if (!scrollAnchorRecovery) lastScrollDiagnostic = diagnostic;
  }
  CFRelease(system);
  if (status != kAXErrorSuccess || !hit) {
    if (hit) CFRelease(hit);
    return @"native-hit-unavailable";
  }
  if (hitPid != pid) {
    if (!lastScrollDiagnostic)
      lastTargetDiagnostic = @{
        @"phase" : @"point-owned-by-other-application",
        @"point" : @[@(point.x), @(point.y)],
        @"chromeContent" : @[@(content.origin.x), @(content.origin.y),
                              @(content.size.width), @(content.size.height)],
      };
    CFRelease(hit);
    return @"native-hit-other-application";
  }
  NSString *title = str(hit, kAXTitleAttribute),
           *description = str(hit, kAXDescriptionAttribute),
           *role = str(hit, kAXRoleAttribute);
  NSString *label = [NSString stringWithFormat:@"%@ %@", title, description];
  if ([label rangeOfString:@"支付|购买|下单|删除|授权|密码|登录|询价"
                   options:NSRegularExpressionSearch]
          .location != NSNotFound) {
    CFRelease(hit);
    return @"sensitive-native-target";
  }
  NSValue *nativeHitFrame = bounds(hit);
  bool hitContainsPoint =
      nativeHitFrame &&
      CGRectContainsPoint(NSRectToCGRect(nativeHitFrame.rectValue), point);
  NSDictionary *control = proof[@"control"];
  NSString *tabName = target[@"name"];
  bool modernDetailTab = [kind isEqual:@"detail-tab"] && [url.path hasPrefix:@"/web/equip/"] &&
                         [control[@"tagName"] isEqual:@"LI"] && [control[@"label"] isEqual:tabName];
  bool verifiedTabInWebArea = false;
  if (!hitContainsPoint && modernDetailTab && [role isEqual:@"AXGroup"]) {
    // Chromium can briefly report the geometry of a different content block after scrolling.
    // The same focused web area must independently expose the exact tab label in the DOM box.
    verifiedTabInWebArea = detailTabInWebArea(hit, area, tabName, targetRect,
        monotonicMs() + MIN(240., proofDeadline - NSDate.date.timeIntervalSince1970 * 1000));
    hitContainsPoint = verifiedTabInWebArea;
  }
  if (!hitContainsPoint && [kind isEqual:@"scroll"]) {
    // Scroll targets viewport center; child flex/overflow containers can return
    // empty/offset bounds even when enclosing web containers hold the pointer.
    id parent = attr(hit, kAXParentAttribute);
    for (int hop = 0; hop < 8 && parent && !hitContainsPoint; hop++) {
      AXUIElementRef parentEl = (__bridge AXUIElementRef)parent;
      pid_t parentPid = 0;
      AXUIElementGetPid(parentEl, &parentPid);
      if (parentPid != pid) break;
      NSValue *pf = bounds(parentEl);
      if (pf && CGRectContainsPoint(NSRectToCGRect(pf.rectValue), point)) {
        hitContainsPoint = true;
        nativeHitFrame = pf;
        break;
      }
      parent = attr(parentEl, kAXParentAttribute);
    }
  }
  if (!hitContainsPoint) {
    CGRect hf = nativeHitFrame ? NSRectToCGRect(nativeHitFrame.rectValue) : CGRectZero;
    lastScrollDiagnostic = @{
      @"phase" : @"hit-bounds-mismatch",
      @"kind" : kind ?: @"",
      @"role" : role ?: @"",
      @"title" : title ?: @"",
      @"point" : @{@"x" : @(point.x), @"y" : @(point.y)},
      @"hitFrame" : @{
        @"x" : @(hf.origin.x),
        @"y" : @(hf.origin.y),
        @"w" : @(hf.size.width),
        @"h" : @(hf.size.height),
      },
    };
    CFRelease(hit);
    return @"native-hit-bounds-mismatch";
  }
  CGRect nativeSliderFrame = CGRectNull;
  double boundedListScroll = 0;
  if ([kind isEqual:@"return-to-list"] || [kind isEqual:@"refresh-list"]) {
    NSURLComponents *destination =
        [NSURLComponents componentsWithString:target[@"url"]];
    if (![destination.host isEqual:@"xyq.cbg.163.com"] ||
        ![@[
          @"/cgi-bin/equipquery.py", @"/cgi-bin/xyq_overall_search.py",
          @"/web/advance/search", @"/web/equip/list"
        ] containsObject:destination.path] ||
        ([kind isEqual:@"refresh-list"] &&
         ![target[@"url"] isEqual:proof[@"url"]]))
      error = @"invalid-navigation-destination";
    else if ([kind isEqual:@"refresh-list"] &&
             [destination.path isEqual:@"/web/advance/search"]) {
      if (!webSearchButtonAtHit(hit, area, control[@"label"], targetRect))
        error = @"native-query-semantic-mismatch";
    }
  } else if ([kind isEqual:@"market-entry"]) {
    NSDictionary *paths = @{
      @"equipment" : @"/cgi-bin/equipquery.py?act=show_overall_search_equip",
      @"pet" : @"/cgi-bin/equipquery.py?act=show_overall_search_pet",
      @"pet-gear" :
          @"/cgi-bin/xyq_overall_search.py?act=show_pet_equip_search_form",
      @"jewelry" :
          @"/cgi-bin/xyq_overall_search.py?act=show_overall_search_lingshi",
      @"yuanshen" :
          @"/cgi-bin/xyq_overall_search.py?act=show_overall_search_yuanshen",
      @"jade" : @"/cgi-bin/xyq_overall_search.py?act=show_overall_search_yupo"
    };
    NSURLComponents *link =
        [NSURLComponents componentsWithString:str(hit, CFSTR("AXURL"))];
    if (![link.host isEqual:@"xyq.cbg.163.com"] ||
        ![[NSString stringWithFormat:@"%@?%@", link.path, link.query]
            isEqual:paths[target[@"category"]]])
      error = @"native-market-entry-mismatch";
  } else if ([kind isEqual:@"scroll"]) {
    NSDictionary *toward = target[@"toward"],
                 *observed = proof[@"scrollTarget"], *r = observed[@"rect"],
                 *rr = observed[@"rowRect"];
    double delta = [target[@"deltaY"] doubleValue];
    if (![toward isKindOfClass:NSDictionary.class] ||
        ![toward isEqual:observed[@"semantic"]] || !isfinite(delta) ||
        fabs(delta) < 1 || fabs(delta) > MIN(vh * 2.75, 2850))
      error = @"native-unbounded-scroll";
    CGRect expected = CGRectMake(content.origin.x + [r[@"x"] doubleValue] * sx,
                                 content.origin.y + [r[@"y"] doubleValue] * sy,
                                 [r[@"width"] doubleValue] * sx,
                                 [r[@"height"] doubleValue] * sy);
    CGRect rowExpected =
        [rr isKindOfClass:NSDictionary.class]
            ? CGRectMake(content.origin.x + [rr[@"x"] doubleValue] * sx,
                         content.origin.y + [rr[@"y"] doubleValue] * sy,
                         [rr[@"width"] doubleValue] * sx,
                         [rr[@"height"] doubleValue] * sy)
            : CGRectZero;
    NSInteger matches = 0;
    bool modernDetail = [url.path hasPrefix:@"/web/equip/"];
    for (id node in nodes) {
      if (scrollNodeMatches((__bridge AXUIElementRef)node, toward, observed,
                            expected, rowExpected, content, delta, modernDetail)) {
        matches++;
        break;
      }
    }
    double fallback = error ? 0 : roleListScrollDistance(
        url, toward, observed, expected, rowExpected, content, delta * sy);
    if (!matches && area)
      matches = countWebAreaScrollMatches(
          area, toward, observed, expected, rowExpected, content, delta, modernDetail,
          monotonicMs() + MIN(fabs(fallback) >= 1.0 ? 180.0 : 700.0,
                            MAX(50.0, proofDeadline - NSDate.date.timeIntervalSince1970 * 1000)));
    if (!matches && fabs(fallback) >= 1.0 && area && !check() &&
        verifiedChromeScrollPoint(point, pid, area)) {
      boundedListScroll = fallback;
      matches = 1;
      NSMutableDictionary *recovery = scrollAnchorRecovery ? [scrollAnchorRecovery mutableCopy]
                                                           : [NSMutableDictionary dictionary];
      recovery[@"scrollScope"] = @"official-role-list";
      recovery[@"distance"] = @(fallback);
      scrollAnchorRecovery = recovery;
    }
    if (!matches) {
      if ([toward[@"kind"] isEqual:@"listing-detail"] && isWebRoleList(url)) {
        NSMutableDictionary *detail = [lastScrollDiagnostic ?: @{} mutableCopy];
        detail[@"roleListViewportConfirmed"] = @([observed[@"rootRoleList"] isEqual:@YES]);
        detail[@"rowHints"] = @([observed[@"rowHints"] isKindOfClass:NSArray.class]
                                    ? [observed[@"rowHints"] count] : 0);
        detail[@"rowContainsAvatarCenter"] =
            @(CGRectContainsPoint(rowExpected, CGPointMake(CGRectGetMidX(expected), CGRectGetMidY(expected))));
        detail[@"fallbackDistance"] = @(fallback);
        lastScrollDiagnostic = detail;
      }
      NSString *guardError = check();
      error = guardError ?: @"native-scroll-target-unverified";
    } else if (CGRectContainsRect(content, expected) ||
               (delta > 0 && CGRectGetMaxY(expected) <= CGRectGetMaxY(content)) ||
               (delta < 0 && CGRectGetMinY(expected) >= CGRectGetMinY(content))) {
      lastScrollDiagnostic = @{
        @"phase" : @"already-in-viewport",
        @"delta" : @(delta),
        @"expected" : @{
          @"x" : @(expected.origin.x),
          @"y" : @(expected.origin.y),
          @"w" : @(expected.size.width),
          @"h" : @(expected.size.height),
        },
        @"content" : @{
          @"x" : @(content.origin.x),
          @"y" : @(content.origin.y),
          @"w" : @(content.size.width),
          @"h" : @(content.size.height),
        },
      };
      error = @"native-scroll-target-unverified";
    }
  } else if ([kind isEqual:@"market-level-handle"]) {
    NSDictionary *slider = proof[@"slider"];
    NSString *sliderId = [target[@"category"] isEqual:@"jewelry"]
                             ? @"equip_level_slider"
                             : @"level_slider";
    double requested = [target[@"value"] doubleValue],
           minimum = [slider[@"minimum"] doubleValue],
           maximum = [slider[@"maximum"] doubleValue],
           step = [slider[@"step"] doubleValue];
    if (![slider[@"id"] isEqual:sliderId] ||
        [slider[@"requested"] doubleValue] != requested ||
        !isfinite(requested + minimum + maximum + step) || step <= 0 ||
        requested < minimum || requested > maximum ||
        fmod(requested - minimum, step) != 0 ||
        ![@[ @"minimum", @"maximum" ] containsObject:target[@"handle"]])
      error = @"native-slider-plan-mismatch";
    AXUIElementRef ancestor = (AXUIElementRef)CFRetain(hit);
    for (int i = 0; i < 8 && ancestor; i++) {
      if ([str(ancestor, CFSTR("AXDOMIdentifier")) isEqual:sliderId]) {
        NSValue *b = bounds(ancestor);
        if (b)
          nativeSliderFrame = NSRectToCGRect(b.rectValue);
      }
      id parent = attr(ancestor, kAXParentAttribute);
      CFRelease(ancestor);
      ancestor =
          parent ? (AXUIElementRef)CFRetain((__bridge CFTypeRef)parent) : NULL;
    }
    if (ancestor)
      CFRelease(ancestor);
    NSDictionary *to = slider[@"to"];
    CGPoint end = CGPointMake(content.origin.x + [to[@"x"] doubleValue] * sx,
                              content.origin.y + [to[@"y"] doubleValue] * sy);
    NSString *current = [slider[@"current"] stringValue];
    if (CGRectIsNull(nativeSliderFrame) ||
        !CGRectContainsPoint(nativeSliderFrame, point) ||
        !CGRectContainsPoint(nativeSliderFrame, end) ||
        !CGRectContainsPoint(content, end) || !current.length ||
        [label rangeOfString:current].location == NSNotFound)
      error = @"native-slider-semantics-unverified";
  } else if ([kind isEqual:@"market-field"]) {
    NSString *domId = str(hit, CFSTR("AXDOMIdentifier"));
    if (![domId isEqual:target[@"field"]] || ![@[
          @"AXTextField", @"AXComboBox", @"AXPopUpButton", @"AXCheckBox",
          @"AXRadioButton"
        ] containsObject:role])
      error = @"native-market-field-mismatch";
  } else if ([kind isEqual:@"market-choice"]) {
    bool matched = false;
    AXUIElementRef ancestor = (AXUIElementRef)CFRetain(hit);
    for (int i = 0; i < 6 && ancestor; i++) {
      if ([str(ancestor, CFSTR("AXDOMIdentifier")) isEqual:target[@"panel"]])
        matched = true;
      id parent = attr(ancestor, kAXParentAttribute);
      CFRelease(ancestor);
      ancestor =
          parent ? (AXUIElementRef)CFRetain((__bridge CFTypeRef)parent) : NULL;
    }
    if (ancestor)
      CFRelease(ancestor);
    NSString *expected = control[@"label"];
    bool structuralStar = false;
    if ([target[@"panel"] isEqual:@"super_sum_star"]) {
      NSString *wanted = [target[@"values"] firstObject],
               *classes = control[@"className"];
      bool group = false;
      NSMutableArray *starPeers = nil;
      AXUIElementRef ancestor = (AXUIElementRef)CFRetain(hit);
      for (int i = 0; i < 7 && ancestor; i++) {
        NSString *groupLabel = [str(ancestor, kAXTitleAttribute)
            stringByAppendingString:str(ancestor, kAXDescriptionAttribute)];
        if ([groupLabel rangeOfString:@"神兽|星级|星"
                              options:NSRegularExpressionSearch]
                .location != NSNotFound)
          group = true;
        NSArray *descendants = tree(ancestor, 0);
        NSMutableArray *radios = [NSMutableArray array];
        for (id child in descendants) {
          AXUIElementRef element = (__bridge AXUIElementRef)child;
          NSString *r = str(element, kAXRoleAttribute);
          if ([@[ @"AXRadioButton", @"AXCheckBox" ] containsObject:r])
            [radios addObject:child];
          NSString *name = [str(element, kAXTitleAttribute)
              stringByAppendingString:str(element, kAXDescriptionAttribute)];
          if ([name rangeOfString:@"神兽|星级"
                          options:NSRegularExpressionSearch]
                  .location != NSNotFound)
            group = true;
        }
        if (radios.count == 4 && group) {
          starPeers = radios;
          break;
        }
        id parent = attr(ancestor, kAXParentAttribute);
        CFRelease(ancestor);
        ancestor = parent ? (AXUIElementRef)CFRetain((__bridge CFTypeRef)parent)
                          : NULL;
      }
      if (ancestor)
        CFRelease(ancestor);
      if (starPeers &&
          [control[@"starValues"] isEqual:@[ @"0", @"1", @"2", @"3" ]]) {
        [starPeers sortUsingComparator:^NSComparisonResult(id a, id b) {
          CGRect x = NSRectToCGRect(
                     bounds((__bridge AXUIElementRef)a).rectValue),
                 y = NSRectToCGRect(
                     bounds((__bridge AXUIElementRef)b).rectValue);
          double dy = CGRectGetMidY(x) - CGRectGetMidY(y),
                 dx = CGRectGetMidX(x) - CGRectGetMidX(y);
          return fabs(dy) > 4
                     ? (dy < 0 ? NSOrderedAscending : NSOrderedDescending)
                     : (dx < 0 ? NSOrderedAscending : NSOrderedDescending);
        }];
        NSInteger index = [control[@"starIndex"] integerValue];
        if (index >= 0 && index < 4 && index == wanted.integerValue) {
          NSValue *b = bounds((__bridge AXUIElementRef)starPeers[index]);
          structuralStar =
              b && CGRectContainsPoint(NSRectToCGRect(b.rectValue), point);
        }
      }
      matched =
          group && [@[ @"0", @"1", @"2", @"3" ] containsObject:wanted] &&
          [control[@"value"] isEqual:wanted] &&
          [classes isKindOfClass:NSString.class] &&
          [[classes
              componentsSeparatedByCharactersInSet:NSCharacterSet
                                                       .whitespaceCharacterSet]
              containsObject:@"js_super_sum_star"] &&
          [@[ @"AXCheckBox", @"AXRadioButton" ] containsObject:role];
    }
    if (!matched ||
        (!structuralStar &&
         (![expected isKindOfClass:NSString.class] || !expected.length ||
          [label rangeOfString:expected].location == NSNotFound)))
      error = @"native-market-choice-mismatch";
  } else if ([@[
               @"market-reset", @"market-reset-server", @"market-expand", @"market-submit",
               @"market-page"
             ] containsObject:kind]) {
    NSString *expectedId = control[@"id"];
    NSString *domId = str(hit, CFSTR("AXDOMIdentifier"));
    if (![expectedId isKindOfClass:NSString.class] || !expectedId.length ||
        ![domId isEqual:expectedId])
      error = @"native-market-control-mismatch";
  } else if ([kind isEqual:@"sort"]) {
    NSString *field =
        [target[@"value"] componentsSeparatedByString:@" "].firstObject;
    NSDictionary *sortPatterns = @{
      @"初防" : @"初防",
      @"初伤" : @"初伤",
      @"初灵" : @"初灵",
      @"初血" : @"初血",
      @"初敏" : @"初敏",
      @"selling_time" : @"上架",
      @"expire_time" : @"到期|剩余时间",
      @"recommd" : @"综合排序|推荐排序",
      @"equip_level" : @"等级",
      @"price" : @"价格",
      @"collect_num" : @"收藏",
      @"expt_gongji" : @"攻修",
      @"expt_fangyu" : @"防修",
      @"expt_fashu" : @"法修",
      @"expt_kangfa" : @"抗法"
    };
    NSString *pattern = sortPatterns[field];
    NSString *sortLabel = appendNodeText(hit, label, false, false, true);
    if (!pattern.length ||
        [sortLabel rangeOfString:pattern options:NSRegularExpressionSearch]
                .location == NSNotFound)
      error = @"native-sort-semantic-mismatch";
  } else if ([kind isEqual:@"listing-detail"]) {
    NSMutableArray *links = [NSMutableArray arrayWithObject:(__bridge id)hit];
    id parent = attr(hit, kAXParentAttribute);
    if (parent)
      [links addObject:parent];
    bool found = false;
    for (id node in links) {
      if (legacyDetailLinkMatches((__bridge AXUIElementRef)node,
                                  target[@"serverId"], target[@"eid"])) {
        found = true;
        break;
      }
    }
    if (!found && [proof[@"href"] isKindOfClass:NSString.class] &&
        [proof[@"href"] length] > 0) {
      id row = findParentWithRole(hit, @"AXRow", 6);
      if (row) {
        for (id descNode in tree((__bridge AXUIElementRef)row, 0)) {
          if (legacyDetailLinkMatches((__bridge AXUIElementRef)descNode,
                                      target[@"serverId"], target[@"eid"])) {
            found = true;
            break;
          }
        }
      }
    }
    if (!found && [url.path isEqual:@"/web/advance/search"] &&
        [control[@"className"] isKindOfClass:NSString.class] &&
        [control[@"className"] containsString:@"product-item-thumb"] &&
        [proof[@"rowRect"] isKindOfClass:NSDictionary.class]) {
      NSDictionary *rr = proof[@"rowRect"];
      CGRect rowExpected =
          CGRectMake(content.origin.x + [rr[@"x"] doubleValue] * sx,
                     content.origin.y + [rr[@"y"] doubleValue] * sy,
                     [rr[@"width"] doubleValue] * sx,
                     [rr[@"height"] doubleValue] * sy);
      CGRect avatarExpected = CGRectMake(content.origin.x + x * sx,
                                         content.origin.y + y * sy, w * sx, h * sy);
      found = webRowThumbMatches(hit, proof[@"rowHints"],
                                 rowExpected, content, false, 0);
      id hitArea = [role isEqual:@"AXWebArea"]
          ? (__bridge id)hit
          : findParentWithRole(hit, @"AXWebArea", 14);
      id hitWindow = attr(hit, kAXWindowAttribute);
      bool sameArea = hitArea && [hitArea isEqual:area];
      bool sameWindow = [hitWindow isEqual:window];
      CGRect hitFrame = NSRectToCGRect(nativeHitFrame.rectValue);
      if (!found && sameArea && [role isEqual:@"AXGroup"] &&
          sameFrameEdges(hitFrame, avatarExpected, 6) &&
          CGRectContainsRect(rowExpected, avatarExpected)) {
        // Chrome may expose the thumbnail itself as an AXGroup without a row
        // ancestor. All four edges still have to independently match its DOM box.
        found = true;
      }
      NSDictionary *listFrame = proof[@"listFrame"];
      if (!found && sameArea && sameWindow &&
          ([@[@"AXGroup", @"AXWebArea"] containsObject:role]) &&
          [listFrame isKindOfClass:NSDictionary.class]) {
        CGRect listExpected = CGRectMake(
            content.origin.x + [listFrame[@"x"] doubleValue] * sx,
            content.origin.y + [listFrame[@"y"] doubleValue] * sy,
            [listFrame[@"width"] doubleValue] * sx,
            [listFrame[@"height"] doubleValue] * sy);
        // Chromium exposes either the clipped results group or its web area.
        // The verified DOM row and avatar still need to fit inside both frames.
        CGRect nativeFrame = [role isEqual:@"AXGroup"] ? listExpected : content;
        found = sameFrameEdges(hitFrame, nativeFrame, 6) &&
                CGRectContainsRect(listExpected, avatarExpected) &&
                CGRectContainsRect(hitFrame, avatarExpected) &&
                CGRectContainsRect(rowExpected, avatarExpected);
      }
      if (!found && (sameArea || ([role isEqual:@"AXGroup"] && sameWindow))) {
        found = webAvatarAtPoint(area, point, avatarExpected, rowExpected, content,
                                proof[@"rowHints"], monotonicMs() + MIN(380.0,
                                  proofDeadline - NSDate.date.timeIntervalSince1970 * 1000));
      }
      if (!found && !lastTargetDiagnostic)
        lastTargetDiagnostic = @{
          @"phase" : @"avatar-hit-unverified",
          @"hitRole" : role,
          @"sameArea" : @(sameArea),
          @"sameWindow" : @(sameWindow),
          @"hitWidth" : @(hitFrame.size.width),
          @"hitHeight" : @(hitFrame.size.height),
          @"expectedWidth" : @(avatarExpected.size.width),
          @"expectedHeight" : @(avatarExpected.size.height),
          @"dx" : @(hitFrame.origin.x - avatarExpected.origin.x),
          @"dy" : @(hitFrame.origin.y - avatarExpected.origin.y),
        };
    }
    if (!found) {
      if (!lastTargetDiagnostic)
        lastTargetDiagnostic = @{
          @"phase" : @"avatar-row-missing",
          @"hitRole" : role,
          @"hasRowRect" : @([proof[@"rowRect"] isKindOfClass:NSDictionary.class]),
          @"hasThumbControl" : @([control[@"className"] isKindOfClass:NSString.class] &&
                                 [control[@"className"] containsString:@"product-item-thumb"]),
        };
      error = @"native-detail-semantic-mismatch";
    }
  } else if ([kind isEqual:@"dismiss-detail-tooltip"]) {
    if (![url.path hasPrefix:@"/web/equip/"] ||
        ![@[@"HTML", @"BODY", @"DIV", @"MAIN", @"SECTION"] containsObject:control[@"tagName"] ?: @""] ||
        ![@[@"AXGroup", @"AXWebArea", @"AXScrollArea", @"AXLayoutArea"] containsObject:role])
      error = @"native-detail-pointer-rest-unverified";
  } else if ([kind isEqual:@"next-page"]) {
    NSString *nextLabel = appendNodeText(hit, label, false, false, true);
    if (![title isEqual:@"下一页"] && ![description isEqual:@"下一页"] &&
        [nextLabel rangeOfString:@"下一页"].location == NSNotFound)
      error = @"native-next-page-semantic-mismatch";
  } else if ([@[
               @"detail-tab", @"detail-subtab", @"detail-entry", @"inspect-item"
             ] containsObject:kind]) {
    NSString *name = target[@"name"];
    bool matched = verifiedTabInWebArea ||
                   (!target[@"childSkill"] && [name isKindOfClass:NSString.class] && name.length &&
                    [label rangeOfString:name].location != NSNotFound);
    if (!matched && modernDetailTab &&
        CGRectContainsRect(CGRectInset(targetRect, -4, -4),
                           NSRectToCGRect(nativeHitFrame.rectValue))) {
      // Chrome can expose the clickable LI as a group and the actual label
      // through the value of its static-text child.
      matched = detailTabNodeMatches(hit, name, targetRect);
      NSArray *children = attr(hit, kAXChildrenAttribute);
      if (!matched && [children isKindOfClass:NSArray.class] && children.count <= 8) {
        for (id child in children) {
          if (detailTabNodeMatches((__bridge AXUIElementRef)child, name, targetRect)) {
            matched = true;
            break;
          }
        }
      }
    }
    if (!matched && modernDetailTab && [role isEqual:@"AXGroup"] &&
        CGRectContainsRect(NSRectToCGRect(nativeHitFrame.rectValue), targetRect)) {
      // Chrome can return the surrounding group at the exact point. Require
      // the focused web area's own tab label inside the same target rectangle.
      matched = detailTabInWebArea(hit, area, name, targetRect,
          monotonicMs() + MIN(240., proofDeadline - NSDate.date.timeIntervalSince1970 * 1000));
    }
    if (!matched && ([@[@"detail-entry", @"inspect-item"] containsObject:kind]) &&
        [url.path hasPrefix:@"/web/equip/"] && [control[@"tagName"] isEqual:@"IMG"]) {
      NSString *source = entryPortraitSource(proof[@"entryPortrait"], target);
      CGRect imageFrame = targetRect;
      NSString *verifiedEquipment = target[@"childSkill"] ? nil :
          equipmentIconSource(proof[@"equipmentIcon"], target);
      if (verifiedEquipment) {
        NSDictionary *icon = proof[@"equipmentIcon"];
        if ([icon[@"rect"] isKindOfClass:NSDictionary.class]) {
          NSDictionary *box = icon[@"rect"];
          if (mapCssRect(content, CGRectMake([box[@"x"] doubleValue], [box[@"y"] doubleValue],
                          [box[@"width"] doubleValue], [box[@"height"] doubleValue]),
                         vw, vh, &imageFrame) && CGRectContainsRect(imageFrame, targetRect))
            source = verifiedEquipment;
        }
      }
      if (source || officialDetailImageContainer(target)) {
        matched = officialDetailImageMatches(hit, target, imageFrame, content, source);
        if (!matched &&
            ([@[@"AXCell", @"AXGroup"] containsObject:role] ||
             ([target[@"location"] isEqual:@"RolePetShipin"] && [(__bridge id)hit isEqual:area])))
          matched = officialDetailImageInGroup(
              hit, area, window, target, imageFrame, content, source,
              monotonicMs() + MIN(380.0, proofDeadline - NSDate.date.timeIntervalSince1970 * 1000));
      }
    }
    if (!matched) {
      if ([@[@"detail-tab", @"detail-entry", @"inspect-item"] containsObject:kind])
        lastTargetDiagnostic = @{
          @"phase" : @"detail-control-unverified",
          @"hitRole" : role,
          @"hitWidth" : @(nativeHitFrame.rectValue.size.width),
          @"hitHeight" : @(nativeHitFrame.rectValue.size.height),
          @"targetWidth" : @(targetRect.size.width),
          @"targetHeight" : @(targetRect.size.height),
          @"hasEntryPortrait" : @([proof[@"entryPortrait"] isKindOfClass:NSDictionary.class]),
        };
      error = @"native-target-semantic-mismatch";
    }
  } else if ([kind isEqual:@"query"]) {
    NSString *stage = target[@"stage"];
    NSString *queryPattern = @"搜索|查询";
    if ([stage isEqual:@"web-server-age"]) {
      NSDictionary *agePatterns = @{
        @"3" : @"3年以上",
        @"2" : @"1到3年",
        @"1" : @"1年(?:以)?内",
      };
      queryPattern = agePatterns[target[@"age"]] ?: @"";
    }
    if (!queryPattern.length) {
      error = @"native-query-semantic-mismatch";
    } else {
      NSString *queryLabel = appendNodeText(hit, label, true, true, false);
      if ([queryLabel rangeOfString:queryPattern
                           options:NSRegularExpressionSearch].location == NSNotFound) {
        queryLabel = appendNodeText(hit, queryLabel, false, false, true);
      }
      if ([queryLabel rangeOfString:queryPattern
                           options:NSRegularExpressionSearch].location == NSNotFound)
        error = @"native-query-semantic-mismatch";
    }
  } else if ([@[ @"jump-page", @"query-field" ] containsObject:kind]) {
    NSString *pattern = [kind isEqual:@"jump-page"] ? @"页"
                        : [target[@"field"] containsString:@"price"]
                            ? @"价格|价"
                            : @"等级|级";
    NSString *pageText = [kind isEqual:@"jump-page"] ? [target[@"page"] stringValue] : nil;
    NSString *jumpLabel =
        [kind isEqual:@"jump-page"]
            ? appendNodeText(hit, label, false, false, true)
            : label;
    NSCharacterSet *ws = NSCharacterSet.whitespaceAndNewlineCharacterSet;
    NSString *trimmedJump =
        [jumpLabel stringByTrimmingCharactersInSet:ws];
    if ([kind isEqual:@"jump-page"] &&
        (([role isEqual:@"AXLink"] && [title isEqual:pageText]) ||
         [trimmedJump isEqual:pageText])) {
    } else if (![role isEqual:@"AXTextField"] ||
               [label rangeOfString:pattern options:NSRegularExpressionSearch]
                       .location == NSNotFound)
      error = @"native-field-semantic-unverified";
  } else
    error = @"unsupported-native-target";
  id verifiedHit = CFBridgingRelease(hit);
  if (error)
    return error;
  if ([kind isEqual:@"return-to-list"] ||
      ([kind isEqual:@"refresh-list"] &&
       ![url.path isEqual:@"/web/advance/search"])) {
    error = key([kind isEqual:@"refresh-list"]
                    ? 15
                    : ([proof[@"ownedChildTab"] boolValue] ? 13 : 33),
                kCGEventFlagMaskCommand);
    return error;
  }
  // Moving the pointer to a click/scroll/key target does not dispatch the action yet.
  bool hoverOnly = [kind isEqual:@"inspect-item"] || [kind isEqual:@"dismiss-detail-tooltip"];
  error = postEvent(CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, point,
                                            kCGMouseButtonLeft),
                    hoverOnly);
  if ([kind isEqual:@"scroll"]) {
    double distance = boundedListScroll ? boundedListScroll : [target[@"deltaY"] doubleValue] * sy;
    double remaining = -round(distance);
    while (!error && fabs(remaining) >= 1.0) {
      if (scrollAnchorRecovery && !verifiedChromeScrollPoint(point, pid, area))
        return @"native-scroll-anchor-changed";
      double step =
          remaining > 0 ? MIN(remaining, 450.0) : MAX(remaining, -450.0);
      error = post(CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitPixel,
                                                 1, (int32_t)llround(step)));
      remaining -= step;
      if (!error && fabs(remaining) >= 1.0) {
        usleep(8000);
        error = pageInputGuard(request, pid);
      }
    }
    return error;
  }
  if (!error && !hoverOnly) {
    usleep(8000);
    error = pageInputGuard(request, pid);
  }
  if (!error && !hoverOnly) {
    error = post(CGEventCreateMouseEvent(NULL, kCGEventLeftMouseDown, point,
                                         kCGMouseButtonLeft));
    if (!error && ![kind isEqual:@"market-level-handle"])
      usleep(8000);
    if (error || ![kind isEqual:@"market-level-handle"])
      releaseButton(point);
  }
  if (!error && [kind isEqual:@"market-level-handle"]) {
    NSDictionary *to = proof[@"slider"][@"to"];
    CGPoint end = CGPointMake(content.origin.x + [to[@"x"] doubleValue] * sx,
                              content.origin.y + [to[@"y"] doubleValue] * sy);
    // The initial mouse-down above owns the drag; every exit releases it.
    for (int i = 1; i <= 8 && !error; i++) {
      CGPoint next = CGPointMake(point.x + (end.x - point.x) * i / 8,
                                 point.y + (end.y - point.y) * i / 8);
      error = post(CGEventCreateMouseEvent(NULL, kCGEventLeftMouseDragged, next,
                                           kCGMouseButtonLeft));
      usleep(15000);
    }
    releaseButton(end);
  }
  if (error && [kind isEqual:@"market-level-handle"])
    releaseButton(point);
  if (!error && [kind isEqual:@"jump-page"] &&
      [control[@"tagName"] isEqual:@"INPUT"]) {
    error = inputText([target[@"page"] stringValue], true, request,
      (__bridge AXUIElementRef)verifiedHit, pid, NSRectToCGRect(nativeHitFrame.rectValue));
    if (!error)
      error = key(36, 0);
  }
  if (!error && [kind isEqual:@"query-field"])
    error = inputText(target[@"value"], false, request,
      (__bridge AXUIElementRef)verifiedHit, pid, NSRectToCGRect(nativeHitFrame.rectValue));
  if (!error && [kind isEqual:@"market-field"]) {
    NSString *type = control[@"type"], *tag = control[@"tagName"];
    if ([tag isEqual:@"SELECT"]) {
      NSInteger option = [control[@"optionIndex"] integerValue];
      if (option < 0 || option > 200)
        error = @"native-option-range";
      else {
        error = key(115, 0);
        for (NSInteger i = 0; i < option && !error; i++)
          error = key(125, 0);
        if (!error)
          error = key(36, 0);
      }
    } else if (![@[ @"checkbox", @"radio" ] containsObject:type])
      error = inputText(target[@"value"], false, request,
        (__bridge AXUIElementRef)verifiedHit, pid, NSRectToCGRect(nativeHitFrame.rectValue));
  }
  return error ?: check();
}
static void observeInputPreemption(bool disabled, bool foreignInput, const InputEventMetadata *event) {
  bool owned = atomic_load_explicit(&ownsInput, memory_order_acquire);
  if (event && (disabled || (foreignInput && owned))) {
    // The tap has one run-loop writer. Publish the grant last so a stale stop
    // cannot pick up a subsequent grant's event while the record is changing.
    uint64_t epoch = atomic_load(&inputGrantEpoch);
    if (owned && epoch && atomic_load(&interruptedEpoch) != epoch) {
      atomic_store(&interruptedEpoch, 0);
      atomic_store(&interruptedType, event->type);
      atomic_store(&interruptedTimeNs, event->timestampNs);
      atomic_store(&interruptedEpoch, epoch);
    }
    unsigned empty = 0;
    // Immutable first-event snapshot: no lock, allocation, Objective-C or I/O here.
    if (atomic_compare_exchange_strong_explicit(&preemptionRecordState, &empty, 1,
        memory_order_acq_rel, memory_order_relaxed)) {
      atomic_store(&firstPreemptionType, event->type);
      atomic_store(&firstEventAtNs, event->timestampNs);
      atomic_store(&firstCallbackAtNs, inputAbsoluteNs());
      atomic_store(&firstGrantAtNs, atomic_load(&inputGrantAtNs));
      atomic_store(&firstGrantEpoch, atomic_load(&inputGrantEpoch));
      atomic_store(&firstSourcePid, event->sourcePid); atomic_store(&firstUserData, event->userData);
      atomic_store(&firstSourceStateID, event->sourceStateID);
      atomic_store(&firstHasMouse, event->hasMouse); atomic_store(&firstMouseLocationAvailable, event->locationAvailable);
      atomic_store(&firstMouseXBits, coordinateBits(event->location.x));
      atomic_store(&firstMouseYBits, coordinateBits(event->location.y));
      atomic_store(&firstMouseDeltaX, event->deltaX); atomic_store(&firstMouseDeltaY, event->deltaY);
      atomic_store(&firstGrantPointerAvailable, atomic_load(&grantPointerAvailable));
      atomic_store(&firstGrantPointerXBits, atomic_load(&grantPointerXBits));
      atomic_store(&firstGrantPointerYBits, atomic_load(&grantPointerYBits));
      atomic_store(&firstOwnedInput, owned); atomic_store(&firstTapDisabled, disabled);
      atomic_store_explicit(&preemptionRecordState, 2, memory_order_release);
    }
  }
  if (disabled) {
    tapReady = false;
    preempted = true;
    return;
  }
  if (!foreignInput) return;
  // Idle input must not poison the next workflow; active page waits still own
  // input. Never wait for activityLock on the event tap's deadline-sensitive thread.
  if (owned) preempted = true;
}
static CGEventRef tapCallback(CGEventTapProxy proxy, CGEventType type,
                              CGEventRef event, void *refcon) {
  bool disabled = type == kCGEventTapDisabledByTimeout ||
                  type == kCGEventTapDisabledByUserInput;
  CGPoint location = event ? CGEventGetLocation(event) : CGPointZero;
  InputEventMetadata metadata = {(uint32_t)type, event ? CGEventGetTimestamp(event) : 0,
    event ? CGEventGetIntegerValueField(event, kCGEventSourceUnixProcessID) : 0,
    event ? CGEventGetIntegerValueField(event, kCGEventSourceUserData) : 0,
    event ? CGEventGetIntegerValueField(event, kCGEventSourceStateID) : 0,
    event && type == kCGEventMouseMoved ? CGEventGetIntegerValueField(event, kCGMouseEventDeltaX) : 0,
    event && type == kCGEventMouseMoved ? CGEventGetIntegerValueField(event, kCGMouseEventDeltaY) : 0,
    location, event && type == kCGEventMouseMoved, event && isfinite(location.x + location.y)};
  observeInputPreemption(disabled, !disabled && metadata.userData != marker, &metadata);
  return event;
}
static void writeResult(NSDictionary *value) {
  static pthread_mutex_t outputLock = PTHREAD_MUTEX_INITIALIZER;
  NSData *data = [NSJSONSerialization dataWithJSONObject:value
                                                 options:NSJSONWritingSortedKeys
                                                   error:NULL];
  pthread_mutex_lock(&outputLock);
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
  pthread_mutex_unlock(&outputLock);
}
int main(int argc, const char **argv) {
  @autoreleasepool {
    mach_timebase_info(&inputTimebase);
    if (argc > 1 && strcmp(argv[1], "--text-event-self-test") == 0) {
      CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
      CGEventRef down = source ? CGEventCreateKeyboardEvent(source, 0, true) : NULL,
                 up = source ? CGEventCreateKeyboardEvent(source, 0, false) : NULL;
      if (!source || !down || !up) {
        writeResult(@{@"kind": @"input-text-event-self-test", @"ok": @NO, @"available": @NO,
          @"error": @"graphics-event-source-unavailable", @"osInputPosted": @NO});
        if (down) CFRelease(down); if (up) CFRelease(up); if (source) CFRelease(source);
        return 2;
      }
      CGEventSetFlags(down, kCGEventFlagMaskCommand | kCGEventFlagMaskShift);
      CGEventSetFlags(up, kCGEventFlagMaskCommand | kCGEventFlagMaskControl);
      configurePlainTextEvent(down, @"120", true);
      configurePlainTextEvent(up, @"120", false);
      UniChar actual[80]; UniCharCount count = 0;
      CGEventKeyboardGetUnicodeString(down, 80, &count, actual);
      bool valid = CGEventGetFlags(down) == 0 && CGEventGetFlags(up) == 0 && count == 3 &&
        actual[0] == '1' && actual[1] == '2' && actual[2] == '0' &&
        CGEventGetType(down) == kCGEventKeyDown && CGEventGetType(up) == kCGEventKeyUp;
      writeResult(@{@"kind": @"input-text-event-self-test", @"ok": @(valid), @"available": @YES,
        @"downFlags": @(CGEventGetFlags(down)), @"upFlags": @(CGEventGetFlags(up)),
        @"unicode": [NSString stringWithCharacters:actual length:count], @"osInputPosted": @NO});
      CFRelease(down); CFRelease(up); CFRelease(source);
      return valid ? 0 : 1;
    }
    if (argc > 1 && strcmp(argv[1], "--preemption-self-test") == 0) {
      // Pure authorization transitions through the exact callback guard; no event
      // tap or OS input is created.
      if (!atomic_is_lock_free(&ownsInput)) return 1;
      stopped = preempted = false; tapReady = true;
      observeInputPreemption(false, true, NULL);
      if (preempted || stopped || !tapReady) return 1;
      acceptedHostInstance = @"guard-host"; acceptedGeneration = 1;
      acceptedStopEpoch = 0; acceptedSessionEpoch = @"guard-session";
      NSDictionary *oldLease = @{@"activityId": @"old-guard", @"authorizationEpoch": @1,
        @"stopEpoch": @0, @"browserSessionEpoch": acceptedSessionEpoch};
      NSDictionary *newLease = @{@"activityId": @"new-guard", @"authorizationEpoch": @2,
        @"stopEpoch": @0, @"browserSessionEpoch": acceptedSessionEpoch};
      NSDictionary *oldEnd = @{@"command": @"activity-end", @"activity": oldLease,
        @"hostInstanceEpoch": acceptedHostInstance, @"hostGeneration": @1};
      NSDictionary *newEnd = @{@"command": @"activity-end", @"activity": newLease,
        @"hostInstanceEpoch": acceptedHostInstance, @"hostGeneration": @1};
      pthread_mutex_lock(&activityLock);
      activeActivity = oldLease; publishInputOwnership();
      pthread_mutex_unlock(&activityLock);
      if (activityCommand(oldEnd) || ownsInput || activeActivity) return 1;
      pthread_mutex_lock(&activityLock);
      activeActivity = newLease; publishInputOwnership();
      pthread_mutex_unlock(&activityLock);
      DesktopGuard ready = {stopped, preempted, tapReady, true, true, false, true, true};
      if (!ownsInput || guardFailure(ready)) return 1; // Idle input allows a new owner.
      observeInputPreemption(false, false, NULL);
      if (preempted) return 1; // Marked native events do not preempt their own workflow.
      if (![activityCommand(oldEnd) isEqual:@"stale-native-activity-end"] ||
        !ownsInput || activeActivity != newLease) return 1;
      invalidateActivityFor(oldLease, @"stale-guard", false);
      if (!ownsInput || activeActivity != newLease || stopped) return 1;
      postedAny = true;
      atomic_store(&grantPointerXBits, coordinateBits(100.5));
      atomic_store(&grantPointerYBits, coordinateBits(-12.25));
      atomic_store(&grantPointerAvailable, true);
      InputEventMetadata event = {kCGEventMouseMoved, atomic_load(&inputGrantAtNs) - 1, 123, 456, 0, 0, 0,
        CGPointMake(100.5, -12.25), true, true};
      // This would deadlock if the callback guard waited for activityLock.
      pthread_mutex_lock(&activityLock);
      observeInputPreemption(false, true, &event);
      pthread_mutex_unlock(&activityLock);
      ready.preempted = preempted;
      NSDictionary *observed = inputPreemptionDiagnostic();
      if (!preempted || !guardFailure(ready) || ![observed[@"ownsInput"] boolValue] ||
        [observed[@"tapDisabled"] boolValue] || [observed[@"sourcePid"] intValue] != 123 ||
        [observed[@"userData"] intValue] != 456 || [observed[@"authorizationEpoch"] intValue] != 2 ||
        [observed[@"diagnosticSchema"] intValue] != 2 || [observed[@"sourceStateID"] intValue] != 0 ||
        [observed[@"mouse"][@"deltaX"] intValue] != 0 || [observed[@"mouse"][@"deltaY"] intValue] != 0 ||
        ![observed[@"grantPointerAvailable"] boolValue] ||
        ![observed[@"mouse"][@"location"] isEqual:observed[@"grantPointer"]] ||
        strtoull([observed[@"eventTimestampNs"] UTF8String], NULL, 10) >=
        strtoull([observed[@"grantTimestampNs"] UTF8String], NULL, 10)) return 1;
      event.deltaX = 7; event.deltaY = -3; event.location = CGPointMake(107.5, -15.25);
      observeInputPreemption(false, true, &event);
      if (![inputPreemptionDiagnostic() isEqual:observed]) return 1;
      preempted = false; postedAny = false;
      observeInputPreemption(false, true, NULL);
      ready.preempted = preempted;
      if (!preempted || !guardFailure(ready)) return 1; // Waiting still owns input.
      preempted = false;
      if (activityCommand(newEnd) || ownsInput || activeActivity) return 1;
      observeInputPreemption(false, true, NULL);
      if (preempted) return 1; // Input after activity end is idle input.
      NSDictionary *laterLease = @{@"activityId": @"later-guard", @"authorizationEpoch": @3,
        @"stopEpoch": @0, @"browserSessionEpoch": acceptedSessionEpoch};
      pthread_mutex_lock(&activityLock);
      activeActivity = laterLease; publishInputOwnership();
      pthread_mutex_unlock(&activityLock);
      if (activityPreemptionDiagnostic(laterLease).count) return 1;
      InputEventMetadata later = {.type = kCGEventKeyDown, .timestampNs = inputAbsoluteNs()};
      observeInputPreemption(false, true, &later);
      observeInputPreemption(false, true, &event);
      NSDictionary *nextRecord = activityPreemptionDiagnostic(laterLease);
      if (!preempted || [nextRecord[@"eventType"] unsignedIntValue] != kCGEventKeyDown ||
          ![nextRecord[@"recordScope"] isEqual:@"first-preemption-in-activity"] ||
          ![activityPreemptionDiagnostic(newLease) isEqual:observed] ||
          ![inputPreemptionDiagnostic() isEqual:observed]) return 1;
      preempted = false;
      pthread_mutex_lock(&activityLock);
      activeActivity = newLease; releaseInputOwnership();
      pthread_mutex_unlock(&activityLock);
      observeInputPreemption(false, true, NULL);
      if (preempted) return 1;
      pthread_mutex_lock(&activityLock);
      publishInputOwnership();
      pthread_mutex_unlock(&activityLock);
      invalidateActivityFor(newLease, @"current-guard", false);
      if (ownsInput || activeActivity || !stopped) return 1;
      atomic_store(&preemptionRecordState, 0); // Only this no-input state test resets the immutable record.
      tapCallback(NULL, kCGEventTapDisabledByTimeout, NULL, NULL);
      if (!preempted || tapReady || ![inputPreemptionDiagnostic()[@"tapDisabled"] boolValue] ||
        inputPreemptionDiagnostic()[@"mouse"]) return 1;
      preempted = false; tapReady = true;
      tapCallback(NULL, kCGEventTapDisabledByUserInput, NULL, NULL);
      if (!preempted || tapReady) return 1; // Both disabled events are unconditional.
      stopped = true; preempted = false;
      observeInputPreemption(false, true, NULL);
      if (!stopped || tapReady) return 1; // Idle gating never clears an explicit stop/disabled tap.
      writeResult(@{@"kind": @"input-preemption-self-test", @"ok": @YES,
        @"checks": @16, @"osInputPosted": @NO});
      return 0;
    }
    if (argc > 1 && strcmp(argv[1], "--self-test") == 0) {
      NSDictionary *childSkill = @{@"kind": @"inspect-item", @"location": @"child_skill_table",
                                   @"childSkill": @{@"childIndex": @0, @"token": NSUUID.UUID.UUIDString}};
      if (![officialDetailImageContainer(childSkill) isEqual:@"child_skill_table"] ||
          officialDetailImageContainer(@{@"kind": @"inspect-item", @"location": @"child_skill_table"}) ||
          officialDetailImageContainer(@{@"kind": @"inspect-item", @"location": @"child_skill_table",
                                         @"childSkill": @{@"childIndex": @0, @"token": @"stale"}}))
        return 1;
      CGRect mapped, content = CGRectMake(-1400, 80, 1200, 800),
                     css = CGRectMake(10, 20, 30, 40);
      if (!mapCssRect(content, css, 1200, 800, &mapped) ||
          mapped.origin.x != -1390 || mapped.origin.y != 100)
        return 1;
      if (!mapCssRect(content, css, 600, 400, &mapped) ||
          mapped.size.width != 60 || mapped.origin.x != -1380)
        return 1;
      if (!mapCssRect(content, css, 2400, 1600, &mapped) ||
          mapped.size.width != 15)
        return 1;
      if (mapCssRect(content, css, 600, 800, &mapped) ||
          mapCssRect(content, CGRectMake(-1, 0, 20, 20), 1200, 800, &mapped) ||
          mapCssRect(content, CGRectMake(1190, 0, 20, 20), 1200, 800,
                     &mapped) ||
          mapCssRect(content, css, 0, 800, &mapped) ||
          mapCssRect(content, CGRectMake(NAN, 0, 20, 20), 1200, 800, &mapped))
        return 1;
      NSURLComponents *roleList = [NSURLComponents componentsWithString:
          @"https://xyq.cbg.163.com/web/advance/search?search_type=overall_search_role&page=2"];
      NSDictionary *toward = @{ @"kind" : @"listing-detail" };
      NSDictionary *observed = @{ @"rootRoleList" : @YES, @"hasThumb" : @YES,
                                  @"rowHints" : @[@"服务器", @"门派"] };
      CGRect hiddenAvatar = CGRectMake(-1380, -460, 40, 40),
             hiddenRow = CGRectMake(-1400, -470, 1000, 60);
      if (roleListScrollDistance(roleList, toward, observed, hiddenAvatar,
                                 hiddenRow, content, -1500) != -800 ||
          roleListScrollDistance(roleList, toward, observed, hiddenAvatar,
                                 CGRectInset(hiddenAvatar, 5, 5), content, -1500) != -800 ||
          roleListScrollDistance(roleList, toward, observed, hiddenAvatar,
                                 CGRectOffset(hiddenRow, 0, 100), content, -1500) != 0 ||
          roleListScrollDistance(roleList, toward, observed, hiddenAvatar,
                                 hiddenRow, content, 200) != 0 ||
          roleListScrollDistance(roleList, toward, observed, hiddenAvatar,
                                 CGRectZero, content, -200) != 0 ||
          roleListScrollDistance(roleList, toward, @{}, hiddenAvatar,
                                 hiddenRow, content, -200) != 0)
        return 1;
      DesktopGuard ready = {false, false, true, true, true, false, true, true};
      if (guardFailure(ready))
        return 1;
      DesktopGuard variants[8] = {ready, ready, ready, ready,
                                  ready, ready, ready, ready};
      variants[0].stopped = true;
      variants[1].preempted = true;
      variants[2].tapReady = false;
      variants[3].accessibility = false;
      variants[4].inputMonitoring = false;
      variants[5].locked = true;
      variants[6].chromeForeground = false;
      variants[7].displayAvailable = false;
      for (int index = 0; index < 8; index++)
        if (!guardFailure(variants[index]))
          return 1;
      if (monitorState(true, false) || monitorState(false, true) ||
          !monitorState(true, true))
        return 1;
      if (!timely(9, 10, 11) || timely(10, 10, 11) || timely(10, 11, 10)) return 1;
      if (!queryFieldValueAllowed(@"price_min", @"100.50") || !queryFieldValueAllowed(@"price_max", @"99999999.99") ||
        !queryFieldValueAllowed(@"price_min", @"") || !queryFieldValueAllowed(@"level_max", @"175") ||
        queryFieldValueAllowed(@"level_min", @"175.5") || queryFieldValueAllowed(@"price_min", @"1;open") ||
        queryFieldValueAllowed(@"price_max", @"100000000") || queryFieldValueAllowed(@"password", @"1")) return 1;
      if (!completeTextSelection(@"100", CFRangeMake(0, 3)) ||
        completeTextSelection(@"100", CFRangeMake(3, 0)) ||
        completeTextSelection(@"100", CFRangeMake(0, 2)) ||
        completeTextSelection(@"100", CFRangeMake(1, 3)) ||
        completeTextSelection(@"100", CFRangeMake(kCFNotFound, 0)) ||
        !completeTextSelection(@"", CFRangeMake(0, 0)) ||
        completeTextSelection(nil, CFRangeMake(0, 0)) ||
        !completeTextSelection(@"😀3", CFRangeMake(0, 3)) ||
        !unchangedTextFrame(CGRectMake(10, 20, 100, 30), CGRectMake(10, 20, 100, 30)) ||
        unchangedTextFrame(CGRectMake(10, 20, 100, 30), CGRectMake(12, 20, 100, 30))) return 1;
      CGRect searchButton = CGRectMake(513, 513, 75, 26);
      if (!webSearchButtonMatches(@"全服搜索", @" 全服搜索 ", searchButton, searchButton) ||
          !webSearchButtonMatches(@"全服搜索", @"全服搜索", searchButton,
                                  CGRectOffset(searchButton, 1, -1)) ||
          webSearchButtonMatches(@"全服搜索", @"搜索", searchButton, searchButton) ||
          webSearchButtonMatches(@"全服搜索", @"全服搜索", searchButton,
                                 CGRectInset(searchButton, 12, 4)) ||
          webSearchButtonMatches(@"全服搜索", @"全服搜索", searchButton,
                                 CGRectOffset(searchButton, 0, 26))) return 1;
      if (!canRecheckWebRefresh(@"refresh-list", @"native-query-semantic-mismatch", false) ||
          canRecheckWebRefresh(@"refresh-list", @"native-query-semantic-mismatch", true) ||
          canRecheckWebRefresh(@"query", @"native-query-semantic-mismatch", false) ||
          canRecheckWebRefresh(@"refresh-list", @"native-hit-other-application", false)) return 1;
      CGSize desktop = CGSizeMake(1440, 900);
      NativeDisplayMode one = {1440, 900, 1440, 900, 0}, two = {1440, 900, 2880, 1800, 0};
      if (!displayScaleMatches(desktop, one, 1, 1) ||
        !displayScaleMatches(desktop, two, 1, 2) ||
        !displayScaleMatches(desktop, two, 1.25, 2.5) ||
        displayScaleMatches(desktop, two, 1, 1) ||
        displayScaleMatches(desktop, (NativeDisplayMode){0, 0, 0, 0, 0}, 1, 2) ||
        displayScaleMatches(desktop, (NativeDisplayMode){1440, 900, 0, 1800, 0}, 1, 2) ||
        displayScaleMatches(desktop, (NativeDisplayMode){1440, 900, NAN, 1800, 0}, 1, 2) ||
        displayScaleMatches(desktop, (NativeDisplayMode){1440, 900, 2880, 900, 0}, 1, 2) ||
        displayScaleMatches(desktop, (NativeDisplayMode){1280, 900, 2560, 1800, 0}, 1, 2) ||
        displayScaleMatches(desktop, (NativeDisplayMode){1440, 900, 2880, 1800, 90}, 1, 2) ||
        displayScaleMatches(desktop, (NativeDisplayMode){1440, 900, 2880, 1800, 270}, 1, 2) ||
        displayScaleMatches(desktop, two, 1, -2) ||
        displayScaleMatches(desktop, two, 0, 2) ||
        displayScaleMatches(desktop, two, 1, NAN)) return 1;
      puts("native activity, query-field, coordinate and desktop-guard self-tests passed (73 "
           "assertions, no input posted)");
      return 0;
    }
    signal(SIGUSR1, emergencyStop);
    // Read from the process Chrome actually launched, even when the tap cannot start.
    NSDictionary *startupPermissions = @{
      @"accessibility": @((bool)AXIsProcessTrusted()),
      @"inputMonitoring": @(CGPreflightListenEventAccess()),
      @"inputMonitorActive": @NO
    };
    dispatch_semaphore_t monitorStarted = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
#ifdef CBG_INPUT_TEST_MONITOR
      usleep(CBG_INPUT_TEST_MONITOR_DELAY_MS * 1000);
      tapReady = CBG_INPUT_TEST_MONITOR_READY != 0;
      dispatch_semaphore_signal(monitorStarted);
#else
      CGEventMask mask = CGEventMaskBit(kCGEventMouseMoved) |
                         CGEventMaskBit(kCGEventLeftMouseDown) |
                         CGEventMaskBit(kCGEventRightMouseDown) |
                         CGEventMaskBit(kCGEventKeyDown) |
                         CGEventMaskBit(kCGEventScrollWheel);
      CFMachPortRef tap = CGEventTapCreate(
          kCGSessionEventTap, kCGHeadInsertEventTap,
          kCGEventTapOptionListenOnly, mask, tapCallback, NULL);
      if (!tap) {
        stopped = true;
        dispatch_semaphore_signal(monitorStarted);
        return;
      }
      CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(NULL, tap, 0);
      if (!source) {
        stopped = true;
        CFRelease(tap);
        dispatch_semaphore_signal(monitorStarted);
        return;
      }
      CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
      CGEventTapEnable(tap, true);
      pthread_mutex_lock(&monitorLock);
      activeMonitorTap = tap;
      pthread_mutex_unlock(&monitorLock);
      tapReady = CGEventTapIsEnabled(tap);
      if (tapReady) {
        // Signal from the running loop, after its event tap source is installed.
        CFRunLoopPerformBlock(CFRunLoopGetCurrent(), kCFRunLoopCommonModes, ^{
          dispatch_semaphore_signal(monitorStarted);
        });
        CFRunLoopRun();
      } else dispatch_semaphore_signal(monitorStarted);
      tapReady = false;
      pthread_mutex_lock(&monitorLock);
      activeMonitorTap = NULL;
      pthread_mutex_unlock(&monitorLock);
      CFRelease(source);
      CFRelease(tap);
#endif
    });
    long startup = dispatch_semaphore_wait(monitorStarted,
      dispatch_time(DISPATCH_TIME_NOW, CBG_INPUT_STARTUP_TIMEOUT_MS * NSEC_PER_MSEC));
    if (startup != 0 || !inputMonitorActive()) {
      stopped = true;
      writeResult(@{@"kind": @"input-unavailable", @"version": @1,
        @"permissions": startupPermissions,
        @"error": startup != 0 ? @"input-monitor-startup-timeout" : @"input-monitor-startup-failed"});
      return 1;
    }
    writeResult(@{@"kind" : @"input-ready", @"version" : @1});
    dispatch_source_t activityWatchdog = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
    dispatch_source_set_timer(activityWatchdog, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC), 100 * NSEC_PER_MSEC, 10 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(activityWatchdog, ^{
      if (atomic_load_explicit(&executingCommand, memory_order_acquire)) return;
      @autoreleasepool {
        pthread_mutex_lock(&activityLock);
        NSDictionary *lease = activeActivity;
        bool active = lease != nil;
        bool expired = active && !timely(monotonicMs(), activityDeadline, progressDeadline);
        CGDirectDisplayID display = activityDisplay;
        pthread_mutex_unlock(&activityLock);
        checkActivityWatchdog(active ? lease : nil, expired, display,
          ^{ return check(); }, ^bool(CGDirectDisplayID value) { return displayAvailable(value); },
          ^(NSDictionary *expected, NSString *reason) { invalidateActivityFor(expected, reason, true); });
      }
    });
    dispatch_resume(activityWatchdog);
    char *line = NULL;
    size_t capacity = 0;
    ssize_t length;
    while ((length = getline(&line, &capacity, stdin)) > 0) {
      @autoreleasepool {
        @try {
          if (length > 512 * 1024) {
            writeResult(@{@"ok" : @NO, @"error" : @"command-size"});
            continue;
          }
          NSDictionary *request = [NSJSONSerialization
              JSONObjectWithData:[NSData dataWithBytes:line length:length]
                         options:0
                           error:NULL];
          if (![request isKindOfClass:NSDictionary.class]) {
            writeResult(@{@"ok" : @NO, @"error" : @"invalid-command"});
            continue;
          }
          NSString *command=request[@"command"], *actionId=request[@"actionId"] ?: request[@"plan"][@"actionId"] ?: @"";
          if ([command hasPrefix:@"activity-"]) {
            NSString *error = activityCommand(request);
            pthread_mutex_lock(&activityLock);
            bool active = activeActivity && ownsInput && !stopped && !preempted &&
              timely(monotonicMs(), activityDeadline, progressDeadline);
            pthread_mutex_unlock(&activityLock);
            writeResult(@{@"ok": @((bool)!error), @"actionId": actionId, @"activityId": request[@"activity"][@"activityId"] ?: @"", @"active": @(active), @"error": error ?: @""});
          } else if ([command isEqual:@"status"])
            writeResult(@{
              @"ok" : @YES,
              @"actionId" : actionId,
              @"activity": activityStatus(),
              @"inputPreemption": inputPreemptionDiagnostic(),
              @"permissions" : @{
                @"accessibility" : @((bool)AXIsProcessTrusted()),
                @"inputMonitoring" : @(CGPreflightListenEventAccess()),
                @"inputMonitorActive" : @(inputMonitorActive()),
                @"screenRecording" : @(CGPreflightScreenCaptureAccess()),
                @"locked" : @(locked()),
                @"displayAvailable": @(anyDisplay()),
                @"frontmostChrome" :
                    @([NSWorkspace.sharedWorkspace.frontmostApplication
                            .bundleIdentifier isEqual:@"com.google.Chrome"])
              }
            });
          else if ([command isEqual:@"stop"]) {
            if ([request[@"hostInstanceEpoch"] isEqual:acceptedHostInstance] &&
                [request[@"hostGeneration"] unsignedLongLongValue] >
                    acceptedGeneration)
              acceptedGeneration =
                  [request[@"hostGeneration"] unsignedLongLongValue];
            stopped = true;
            invalidateActivity(@"native-stop", false);
            writeResult(@{@"ok" : @YES, @"actionId" : actionId});
          } else if ([command isEqual:@"resume"]) {
            invalidateActivity(@"native-resume-invalidated-old-activity", false);
            NSString *instance = request[@"hostInstanceEpoch"],
                     *session = request[@"browserSessionEpoch"];
            uint64_t generation =
                [request[@"hostGeneration"] unsignedLongLongValue];
            int64_t epoch = [request[@"stopEpoch"] longLongValue];
            if (![instance isKindOfClass:NSString.class] ||
                ![session isKindOfClass:NSString.class] || !instance.length ||
                !session.length || generation < acceptedGeneration ||
                epoch < acceptedStopEpoch ||
                (acceptedHostInstance && ![acceptedHostInstance
                                             isEqual:instance])) {
              stopped = true;
              writeResult(@{
                @"ok" : @NO,
                @"actionId" : actionId,
                @"error" : @"invalid-native-resume-authority"
              });
            } else if (!inputMonitorActive()) {
              stopped = true;
              writeResult(@{
                @"ok" : @NO,
                @"actionId" : actionId,
                @"error" : @"input-monitor-disabled-restart-host"
              });
            } else {
              acceptedHostInstance = instance;
              acceptedSessionEpoch = session;
              acceptedGeneration = generation;
              acceptedStopEpoch = epoch;
              stopped = false;
              preempted = false;
              writeResult(@{@"ok" : @YES, @"actionId" : actionId});
            }
          } else if ([command isEqual:@"execute"]) {
            postedAny = false;
            lastScrollDiagnostic = nil;
            scrollAnchorRecovery = nil;
            lastTargetDiagnostic = nil;
            atomic_store_explicit(&executingCommand, true, memory_order_release);
            NSString *error = nil;
            @try {
              error = validateAndExecute(request);
            } @finally {
              atomic_store_explicit(&executingCommand, false, memory_order_release);
            }
            if (!error && postedAny) { pthread_mutex_lock(&activityLock); lastPostedAction = actionId; pthread_mutex_unlock(&activityLock); }
            if (error) {
              NSMutableDictionary *failure = [@{
                @"ok" : @NO,
                @"actionId" : actionId,
                @"error" : error,
                @"inputPreemption" : activityPreemptionDiagnostic(request[@"plan"][@"activity"]),
                @"posted" : @(postedAny)
              } mutableCopy];
              if (lastTargetDiagnostic || lastScrollDiagnostic)
                failure[@"detail"] = lastTargetDiagnostic ?: lastScrollDiagnostic;
              writeResult(failure);
            } else {
              NSMutableDictionary *success = [@{
                @"ok" : @YES,
                @"actionId" : actionId,
                @"state" : @"input_posted_result_unconfirmed",
                @"posted" : @(postedAny),
                @"scrollFromY" :
                        request[@"proof"][@"scrollTarget"][@"rect"][@"y"]
                    ?: @0
              } mutableCopy];
              if (scrollAnchorRecovery) success[@"scrollAnchorRecovery"] = scrollAnchorRecovery;
              writeResult(success);
            }
            lastScrollDiagnostic = nil;
            scrollAnchorRecovery = nil;
            lastTargetDiagnostic = nil;
            NSDictionary *target = request[@"plan"][@"target"];
            NSString *kind = [target[@"kind"] isEqual:@"scroll"] ? target[@"toward"][@"kind"] : target[@"kind"];
            bool localReadRejection = !postedAny &&
                [request[@"proof"][@"url"] hasPrefix:@"https://xyq.cbg.163.com/web/equip/"] &&
                [@[@"inspect-item", @"detail-entry", @"detail-tab", @"detail-subtab", @"dismiss-detail-tooltip"]
                    containsObject:kind ?: @""] &&
                [@[@"native-detail-pointer-rest-unverified", @"native-page-ax-read-failed", @"native-hit-bounds-mismatch",
                   @"native-target-semantic-mismatch", @"native-scroll-target-unverified"]
                    containsObject:error ?: @""];
            bool localListingScrollRejection = !postedAny &&
                [target[@"kind"] isEqual:@"scroll"] && [kind isEqual:@"listing-detail"] &&
                [error isEqual:@"native-scroll-target-unverified"] &&
                isWebRoleList([NSURLComponents componentsWithString:request[@"proof"][@"url"]]);
            if (error && !localReadRejection &&
                !localListingScrollRejection &&
                !canRecheckWebRefresh(target[@"kind"], error, postedAny))
              invalidateActivityFor(request[@"plan"][@"activity"], error, true);
          } else
            writeResult(@{
              @"ok" : @NO,
              @"actionId" : actionId,
              @"error" : @"unsupported-command"
            });
        } @catch (NSException *exception) {
          stopped = true;
          invalidateActivity(@"native-invalid-command", true);
          writeResult(@{@"ok" : @NO, @"error" : @"native-invalid-command"});
        }
      }
    }
    free(line);
    dispatch_source_cancel(activityWatchdog);
    invalidateActivity(@"native-input-disconnected", false);
    return 0;
  }
}
