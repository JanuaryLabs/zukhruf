// The IOPMConnection functions of IOKit that the helper calls. IOKit exports
// them (IOKit.tbd of the macOS SDK), but only the private header
// IOPMLibPrivate.h of IOKitUser declares them, so the helper declares them
// here with the same signatures, as WebKit does in pal/spi/cocoa/IOPMLibSPI.h
// (ADR 0002).
#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOReturn.h>
#include <dispatch/dispatch.h>
#include <stdbool.h>
#include <stdint.h>

typedef const struct __IOPMConnection *IOPMConnection;
typedef uint32_t IOPMConnectionMessageToken;
typedef uint32_t IOPMCapabilityBits;

// IOPMLibPrivate.h: kIOPMCapabilityCPU, Video, Audio, Network and Disk, and
// kIOPMSleepWakeInterest, their union, "for the usual sleep, wake, and
// darkwake notifications".
#define kIOPMCapabilityCPU 0x1
#define kIOPMCapabilityVideo 0x2
#define kIOPMCapabilityAudio 0x4
#define kIOPMCapabilityNetwork 0x8
#define kIOPMCapabilityDisk 0x10
// A constant, not a macro as in the private header: Swift imports no macro
// that is an expression.
static const IOPMCapabilityBits kIOPMSleepWakeInterest =
    kIOPMCapabilityCPU | kIOPMCapabilityDisk | kIOPMCapabilityNetwork |
    kIOPMCapabilityVideo | kIOPMCapabilityAudio;

typedef void (*IOPMEventHandlerType)(void *param, IOPMConnection connection,
                                     IOPMConnectionMessageToken token,
                                     IOPMCapabilityBits eventDescriptor);

IOReturn IOPMConnectionCreate(CFStringRef myName, IOPMCapabilityBits interests,
                              IOPMConnection *newConnection);
IOReturn IOPMConnectionSetNotification(IOPMConnection myConnection, void *param,
                                       IOPMEventHandlerType handler);
void IOPMConnectionSetDispatchQueue(IOPMConnection myConnection,
                                    dispatch_queue_t myQueue);
IOReturn IOPMConnectionAcknowledgeEvent(IOPMConnection connect,
                                        IOPMConnectionMessageToken token);
IOReturn IOPMConnectionRelease(IOPMConnection connection);
IOPMCapabilityBits IOPMConnectionGetSystemCapabilities(void);
bool IOPMIsADarkWake(IOPMCapabilityBits);
bool IOPMIsAUserWake(IOPMCapabilityBits);
bool IOPMIsASleep(IOPMCapabilityBits);
