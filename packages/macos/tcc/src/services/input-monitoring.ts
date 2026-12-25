import { JxaRequest } from '../native/jxa-request.ts';
import { nodeFfi } from '../native/node-ffi.ts';
import { PromptedService } from '../prompted-service.ts';

// IOHIDAccessType (IOKit/hidsystem/IOHIDLib.h:171-178): Granted is 0.
export const inputMonitoringStatuses = [
  'granted',
  'denied',
  'unknown',
] as const;
export type InputMonitoringStatus = (typeof inputMonitoringStatuses)[number];

export class InputMonitoring extends PromptedService<InputMonitoringStatus> {
  readonly name = 'kTCCServiceListenEvent';
  protected readonly paneKey = 'LISTEN_EVENT';
  protected readonly anchor = 'Privacy_ListenEvent';

  protected readonly requestScript = JxaRequest.direct(
    ['IOKit'],
    "'IOHIDRequestAccess', ['bool', ['unsigned int']]",
    // kIOHIDRequestTypeListenEvent (IOKit/hidsystem/IOHIDLib.h:213)
    '$.IOHIDRequestAccess(1)',
  ).source;

  status(): InputMonitoringStatus {
    using iokit = new (nodeFfi().DynamicLibrary)(
      '/System/Library/Frameworks/IOKit.framework/IOKit',
    );
    // kIOHIDRequestTypeListenEvent (IOKit/hidsystem/IOHIDLib.h:192)
    return this.named(
      inputMonitoringStatuses,
      iokit.getFunction('IOHIDCheckAccess', {
        arguments: ['uint32'],
        return: 'uint32',
      })(1),
    );
  }
}
