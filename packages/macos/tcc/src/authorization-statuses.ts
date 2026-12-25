// Apple's status values, in the order of their raw values in the SDK headers
// of macOS 27 (MacOSX27.2.sdk).

// AVAuthorizationStatus (AVFoundation/AVCaptureDevice.h:2159-2163).
export const avFoundationStatuses = [
  'notDetermined',
  'restricted',
  'denied',
  'authorized',
] as const;
export type AVFoundationStatus = (typeof avFoundationStatuses)[number];

// EKAuthorizationStatus (EventKit/EKTypes.h:27-34).
export const eventKitStatuses = [
  'notDetermined',
  'restricted',
  'denied',
  'fullAccess',
  'writeOnly',
] as const;
export type EventKitStatus = (typeof eventKitStatuses)[number];

// PHAuthorizationStatus (Photos/PHPhotoLibrary.h:21-28).
export const photosStatuses = [
  'notDetermined',
  'restricted',
  'denied',
  'authorized',
  'limited',
] as const;
export type PhotosStatus = (typeof photosStatuses)[number];
