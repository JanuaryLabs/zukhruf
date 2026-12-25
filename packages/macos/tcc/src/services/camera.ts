import {
  type AVFoundationStatus,
  avFoundationStatuses,
} from '../authorization-statuses.ts';
import { JxaRequest } from '../native/jxa-request.ts';
import { ObjectiveCClass } from '../native/objective-c-class.ts';
import { PromptedService } from '../prompted-service.ts';

export class Camera extends PromptedService<AVFoundationStatus> {
  readonly name = 'kTCCServiceCamera';
  protected readonly paneKey = 'CAMERA';
  protected readonly anchor = 'Privacy_Camera';

  protected readonly requestScript = JxaRequest.decided(
    ['AVFoundation'],
    "C('AVCaptureDevice').requestAccessForMediaTypeCompletionHandler($.AVMediaTypeVideo, () => {});",
    "Number(C('AVCaptureDevice').authorizationStatusForMediaType($.AVMediaTypeVideo)) === 0",
  ).source;

  status(): AVFoundationStatus {
    return this.named(
      avFoundationStatuses,
      new ObjectiveCClass(
        '/System/Library/Frameworks/AVFoundation.framework/AVFoundation',
        'AVCaptureDevice',
      ).integerFor('authorizationStatusForMediaType:', 'AVMediaTypeVideo'),
    );
  }
}
