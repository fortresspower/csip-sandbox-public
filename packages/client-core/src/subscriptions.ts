import { subscriptionData as readOffers, sfdiFromLfdi as sfdi, parseSubscriptions, parseSubscription, subscriptionOwner, serializeSubscription } from '@fortress-csip/protocol';
import { CsipProtocolError, type CsipTransport } from './types.js';
import { withRequestDeadline } from './request-deadline.js';

export interface SubscriptionRequest { resource: string; limit: number; callback: string }
export interface SubscriptionMember extends SubscriptionRequest { location: string; incompatible?: boolean }

function check(ok: unknown): asserts ok {
  if (!ok) throw new CsipProtocolError('Invalid subscription data');
}

export function subscriptionUrl(value: string, base: string): URL {
  check(value && !/[\\\s#]|^\/\/|%(?![\da-f]{2})|%(?:25|2f|5c|2e)|(?:^|\/)\.{1,2}(?:[/?]|$)/i.test(value));
  const url = new URL(value, base);
  check(url.protocol === 'https:' && url.origin === new URL(base).origin && !url.username && !url.password);
  return url;
}

export class SubscriptionClient {
  readonly endpoint: string;
  constructor(private transport: Pick<CsipTransport, 'request' | 'origin'>, href: string, private signal?: AbortSignal) {
    this.endpoint = subscriptionUrl(href, transport.origin).href;
    check(!this.endpoint.includes('?') && new URL(this.endpoint).pathname !== '/');
  }

  private resource(value: string) {
    // Preserve the exact path, including trailing slash and percent escapes.
    const absolute = /^(https:\/\/[^/?#]+)(\/.*)$/i.exec(value);
    return absolute && new URL(absolute[1]).origin === this.transport.origin && !absolute[1].includes('@') ? absolute[2] : value;
  }

  private member(value: string) {
    const uri = subscriptionUrl(value, this.endpoint);
    check(uri.href.startsWith(this.endpoint.replace(/\/?$/, '/')) && uri.pathname.at(-1) !== '/');
    return uri.href;
  }

  private async send(method: 'GET' | 'POST' | 'DELETE', href: string, body?: string, beforeSend?: () => void) {
    const res = await withRequestDeadline(method, href, 3000, signal =>
      this.transport.request(method, href, { signal, noRedirect: true, body, beforeSend }), this.signal);
    if (!(method === 'GET' ? res.status === 200 : method === 'POST' ? [201, 204].includes(res.status) : res.status === 204))
      throw new CsipProtocolError('Subscription request failed', res.status);
    return res;
  }

  async list(): Promise<SubscriptionMember[]> {
    const members = new Map<string, SubscriptionMember>();
    let all: number | undefined;
    let pages = 0;
    do {
      check(++pages <= 2000);
      const res = await this.send('GET', this.endpoint + '?s=' + members.size + '&l=255');
      const page = parseSubscriptions(res.body);
      all ??= page.all;
      check(subscriptionUrl(page.href, this.endpoint).href.split('?')[0] === this.endpoint);
      check(Number.isInteger(all) && all >= 0 && all <= 65535 && page.all === all && page.results === page.items.length
        && page.results <= 255 && (page.results || !all));
      for (const { href, resource, callback, limit, encoding, level, conditional } of page.items) {
        const location = this.member(href);
        check(!members.has(location) && Number.isInteger(limit) && limit >= 0 && limit <= 65535);
        members.set(location, { location, resource: this.resource(resource), callback, limit,
          ...(encoding !== 0 || level !== '+S1' || conditional ? { incompatible: true } : {}) });
      }
      check(members.size <= all);
    } while (members.size < all);
    return [...members.values()];
  }

  async post({ resource, limit, callback }: SubscriptionRequest, beforeSend?: () => void) {
    check(resource.startsWith('/') && !subscriptionUrl(resource, this.endpoint).search);
    check(Number.isInteger(limit) && limit >= 0 && limit <= 65535 && /^https:\/\//i.test(callback));
    subscriptionUrl(callback, callback);
    const res = await this.send('POST', this.endpoint, serializeSubscription(resource, limit, callback), beforeSend);
    const locations = Object.entries(res.headers).filter(([key]) => key.toLowerCase() === 'location');
    try {
      check(locations.length === 1);
      return this.member(locations[0][1]);
    } catch { throw new CsipProtocolError('Unsafe subscription Location', res.status); }
  }

  async matches(expected: SubscriptionMember) {
    const location = this.member(expected.location);
    const item = parseSubscription((await this.send('GET', location)).body);
    return this.member(item.href) === location && item.callback === expected.callback && this.resource(item.resource) === this.resource(expected.resource)
      && item.limit === expected.limit && item.encoding === 0 && item.level === '+S1' && !item.conditional;
  }

  async remove(location: string, callback: string, beforeSend?: () => void, resource?: string) {
    const href = this.member(location);
    const owner = subscriptionOwner((await this.send('GET', href)).body);
    if (this.member(owner.href) === href && owner.callback === callback
      && (!resource || this.resource(owner.resource ?? '') === resource))
      await this.send('DELETE', href, undefined, beforeSend);
  }
}

export const subscriptionData = (xml: string) => readOffers(xml);
export const subscriptionSfdi = (lfdi: string) => String(sfdi(lfdi));
