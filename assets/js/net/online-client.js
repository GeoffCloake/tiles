// assets/js/net/online-client.js
// Thin wrapper around sync.php. Every method returns the parsed JSON response
// ({ ok: true, ... } or { ok: false, error: '...' }). Network errors throw.
// Snapshots travel as a JSON string (stateJson); responses get it decoded
// into `state` here so callers see one shape.

export const PROTOCOL = 2;

export class OnlineClient {
  constructor(baseUrl = './sync.php') {
    this.baseUrl = baseUrl;
  }

  async _post(action, body) {
    const res = await fetch(`${this.baseUrl}?action=${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, protocol: PROTOCOL, ...body }),
    });
    return this._decode(await res.json());
  }

  async _get(action, params) {
    const qs = new URLSearchParams({ action, ...params }).toString();
    const res = await fetch(`${this.baseUrl}?${qs}`);
    return this._decode(await res.json());
  }

  _decode(res) {
    if (res && typeof res.stateJson === 'string') {
      try { res.state = JSON.parse(res.stateJson); } catch { res.state = null; }
      delete res.stateJson;
    }
    return res;
  }

  health()                    { return this._get('health', {}); }
  create(name, config)        { return this._post('create', { name, config }); }
  join(code, name)            { return this._post('join', { code, name }); }
  resume(code, token)         { return this._post('resume', { code, token }); }
  poll(code, since, token)    { return this._get('poll', { code, since, token }); }
  start(code, token, payload) { return this._post('start', { code, token, ...payload }); }
  move(code, token, payload)  { return this._post('move', { code, token, ...payload }); }
  reset(code, token)          { return this._post('reset', { code, token }); }
  leave(code, token)          { return this._post('leave', { code, token }); }
}
