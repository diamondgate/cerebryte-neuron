export { createApp } from './app.js';
export { CompositeSignatureError, verifyCompositeSignature } from './crypto/composite.js';
export {
  contentHash,
  parseSignedObject,
  signatureContext,
  SignedObjectRejection,
  signedObjectRejectionReasons,
} from './protocol/signed-object.js';
export type {
  ProtocolVersion,
  SignatureLabel,
  SignatureRole,
  SignatureSlot,
  SignedObject,
  SignedObjectHeader,
  SignedObjectRejectionReason,
  SignerReference,
} from './protocol/signed-object.js';
