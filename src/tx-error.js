/** Invalid signed transaction or context-dependent rejection in the ledger. */
export class TxError extends Error {
  constructor(message, code = 'invalid') {
    super(message);
    this.name = 'TxError';
    this.code = code;
  }
}
