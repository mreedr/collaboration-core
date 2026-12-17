export class Refusal extends Error {
  constructor(message, status = 409, code) {
    super(message);
    this.name = 'Refusal';
    this.status = status;
    this.code = code ?? (status === 403 ? 'forbidden' : status === 410 ? 'ended'
      : status === 404 ? 'not-found' : status === 409 ? 'not-open' : 'invalid');
  }
}
