import { JxaRequest } from '../native/jxa-request.ts';
import { ObjectiveCClass } from '../native/objective-c-class.ts';
import { PromptedService } from '../prompted-service.ts';

// CNAuthorizationStatus (Contacts/CNContactStore.h:35-47) without the iOS-only
// Limited.
export const contactsStatuses = [
  'notDetermined',
  'restricted',
  'denied',
  'authorized',
] as const;
export type ContactsStatus = (typeof contactsStatuses)[number];

export class Contacts extends PromptedService<ContactsStatus> {
  readonly name = 'kTCCServiceAddressBook';
  protected readonly paneKey = 'CONTACTS';
  protected readonly anchor = 'Privacy_Contacts';

  protected readonly requestScript = JxaRequest.decided(
    ['Contacts'],
    "const store = C('CNContactStore').alloc.init;\nstore.requestAccessForEntityTypeCompletionHandler(0, () => {});",
    "Number(C('CNContactStore').authorizationStatusForEntityType(0)) === 0",
  ).source;

  status(): ContactsStatus {
    // CNEntityTypeContacts (Contacts/CNContactStore.h:74)
    return this.named(
      contactsStatuses,
      new ObjectiveCClass(
        '/System/Library/Frameworks/Contacts.framework/Contacts',
        'CNContactStore',
      ).integer('authorizationStatusForEntityType:', 0),
    );
  }
}
