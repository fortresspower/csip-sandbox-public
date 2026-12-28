import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AssignmentDiscovery,
  CsipDiscoveryError,
  CsipProtocolError,
  MemorySessionStore,
  ResourceClient,
} from '../src/index.js';
import { link, startFixture, xml, type RunningFixture } from './fixture-server.js';

const DEVICE_ALPHA = '1111111111111111111111111111111111111111';

const curveContent = (id: number): string =>
  `<mRID>C0FFEE0${id}</mRID><creationTime>${1_700_000_000 + id}</creationTime>`
  + `<CurveData><xvalue>${100 + id}</xvalue><yvalue>${-id}</yvalue></CurveData>`
  + '<curveType>11</curveType><xMultiplier>0</xMultiplier><yMultiplier>0</yMultiplier><yRefType>3</yRefType>';

type Handler = (request: IncomingMessage, response: ServerResponse, url: URL) => void;

describe('ResourceClient.derCurves', () => {
  const fixtures: RunningFixture[] = [];
  afterEach(async () => Promise.all(fixtures.splice(0).map((fixture) => fixture.close())));

  /** Starts a fixture that records the path and query of every request it receives. */
  async function start(handler: (fixture: RunningFixture) => Handler) {
    const requests: string[] = [];
    let fixture!: RunningFixture;
    fixture = await startFixture((request, response) => {
      const url = new URL(request.url ?? '/', 'http://fixture');
      requests.push(`${url.pathname.slice(fixture.prefix.length)}${url.search}`);
      handler(fixture)(request, response, url);
    });
    fixtures.push(fixture);
    return { fixture, requests, listHref: `${fixture.prefix}/derp/1/dc` };
  }

  const curve = (fixture: RunningFixture, id: number): string =>
    `<DERCurve href="${fixture.prefix}/derp/1/dc/${id}">${curveContent(id)}</DERCurve>`;

  /** Serves `total` curves, cut into pages by the `s` and `l` query values. */
  const paged = (total: number, options: { nextLinks?: boolean } = {}) => (fixture: RunningFixture): Handler =>
    (_request, response, url) => {
      if (url.pathname !== `${fixture.prefix}/derp/1/dc`) {
        response.writeHead(404).end();
        return;
      }
      const start = Number(url.searchParams.get('s') ?? 0);
      const limit = Number(url.searchParams.get('l'));
      const ids = Array.from({ length: total }, (_unused, index) => index + 1).slice(start, start + limit);
      const next = options.nextLinks && start + limit < total
        ? `<Link rel="next" href="${fixture.prefix}/derp/1/dc?s=${start + limit}&amp;l=${limit}"/>`
        : '';
      response.writeHead(200, { 'content-type': 'application/sep+xml', etag: '"paged"' });
      response.end(xml('DERCurveList', next + ids.map(id => curve(fixture, id)).join(''), ` all="${total}" results="${ids.length}"`));
    };

  it('reads a list of one page, each curve as derCurve reads it', async () => {
    const { fixture, requests, listHref } = await start(served => (_request, response, url) => {
      const single = url.pathname.match(/\/derp\/1\/dc\/(\d)$/);
      response.writeHead(200, { 'content-type': 'application/sep+xml' });
      response.end(single
        ? xml('DERCurve', curveContent(Number(single[1])), ` href="${url.pathname}"`)
        : xml('DERCurveList', curve(served, 1) + curve(served, 2), ' all="2" results="2"'));
    });
    const resources = new ResourceClient({ transport: fixture.transport, store: new MemorySessionStore() });

    const curves = await resources.derCurves(listHref);

    expect(requests).toEqual(['/derp/1/dc?l=500']);
    expect(curves).toHaveLength(2);
    expect(curves[0]).toMatchObject({
      href: `${fixture.prefix}/derp/1/dc/1`, mRID: 'C0FFEE01', creationTime: 1_700_000_001,
      CurveData: [{ xvalue: 101, yvalue: -1 }], curveType: 11, xMultiplier: 0, yMultiplier: 0, yRefType: 3,
    });
    expect(curves[0]).toStrictEqual(await resources.derCurve(`${fixture.prefix}/derp/1/dc/1`));
    expect(curves[1]).toStrictEqual(await resources.derCurve(`${fixture.prefix}/derp/1/dc/2`));
  });

  it('reads an empty list', async () => {
    const { fixture, listHref } = await start(paged(0));
    const resources = new ResourceClient({ transport: fixture.transport, store: new MemorySessionStore() });
    expect(await resources.derCurves(listHref)).toEqual([]);
  });

  it.each([
    ['by offset', {}, ['/derp/1/dc?l=2', '/derp/1/dc?l=2&s=2', '/derp/1/dc?l=2&s=4']],
    ['by next links', { nextLinks: true }, ['/derp/1/dc?l=2', '/derp/1/dc?s=2&l=2', '/derp/1/dc?s=4&l=2']],
  ])('reads a list of three pages %s', async (_name, options, expectedRequests) => {
    const { fixture, requests, listHref } = await start(paged(5, options));
    const resources = new ResourceClient({ transport: fixture.transport, store: new MemorySessionStore(), requestedPageItems: 2 });

    const curves = await resources.derCurves(listHref);

    expect(requests).toEqual(expectedRequests);
    expect(curves.map(item => item.mRID)).toEqual(['C0FFEE01', 'C0FFEE02', 'C0FFEE03', 'C0FFEE04', 'C0FFEE05']);
  });

  it('gives the protocol error with status 404 when the list does not exist', async () => {
    const { fixture, listHref } = await start(() => (_request, response) => {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('no such list');
    });
    const resources = new ResourceClient({ transport: fixture.transport, store: new MemorySessionStore() });

    const failure = await resources.derCurves(listHref).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CsipProtocolError);
    expect(failure).not.toBeInstanceOf(CsipDiscoveryError);
    expect(failure).toMatchObject({ name: 'CsipProtocolError', status: 404 });
  });

  it('gives the protocol error with status 404 when a later page does not exist, and keeps no page', async () => {
    const { fixture, listHref } = await start(served => (request, response, url) => {
      if (url.searchParams.has('s')) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { etag: '"first"' });
      response.end(xml('DERCurveList', curve(served, 1), ' all="2" results="1"'));
    });
    const store = new MemorySessionStore();
    const resources = new ResourceClient({ transport: fixture.transport, store, requestedPageItems: 1 });

    await expect(resources.derCurves(listHref)).rejects.toMatchObject({ name: 'CsipProtocolError', status: 404 });
    expect(await store.loadResource(resources.canonicalHref(`${listHref}?l=1`))).toBeUndefined();
  });

  it('uses the stored page on 304 and the new page when the list changes', async () => {
    let etag = '"curves-1"';
    let count = 2;
    const conditional: (string | undefined)[] = [];
    const statuses: number[] = [];
    const { fixture, listHref } = await start(served => (request, response) => {
      conditional.push(request.headers['if-none-match']);
      if (request.headers['if-none-match'] === etag) {
        statuses.push(304);
        response.writeHead(304).end();
        return;
      }
      statuses.push(200);
      response.writeHead(200, { 'content-type': 'application/sep+xml', etag });
      const items = Array.from({ length: count }, (_unused, index) => curve(served, index + 1)).join('');
      response.end(xml('DERCurveList', items, ` all="${count}" results="${count}"`));
    });
    const store = new MemorySessionStore();
    const resources = new ResourceClient({ transport: fixture.transport, store });

    const first = await resources.derCurves(listHref);
    const stored = await store.loadResource(resources.canonicalHref(`${listHref}?l=500`));
    expect(stored?.etag).toBe('"curves-1"');
    expect(stored?.body).toContain('<DERCurveList');

    const second = await resources.derCurves(listHref);
    expect(statuses).toEqual([200, 304]);
    expect(conditional).toEqual([undefined, '"curves-1"']);
    expect(second).toStrictEqual(first);
    expect(second.map(item => item.mRID)).toEqual(['C0FFEE01', 'C0FFEE02']);

    etag = '"curves-2"';
    count = 3;
    const third = await resources.derCurves(listHref);
    expect(statuses).toEqual([200, 304, 200]);
    expect(third.map(item => item.mRID)).toEqual(['C0FFEE01', 'C0FFEE02', 'C0FFEE03']);
  });

  it('refuses a list above the size limits with the refusal of the other lists', async () => {
    const programs = (total: number) => (fixture: RunningFixture): Handler => (_request, response, url) => {
      const start = Number(url.searchParams.get('s') ?? 0);
      const limit = Number(url.searchParams.get('l'));
      const ids = Array.from({ length: total }, (_unused, index) => index + 1).slice(start, start + limit);
      const items = ids.map(id => `<DERProgram href="${fixture.prefix}/derp/${id}"><mRID>P${id}</mRID><primacy>1</primacy></DERProgram>`).join('');
      response.writeHead(200, { etag: '"programs"' });
      response.end(xml('DERProgramList', items, ` all="${total}" results="${ids.length}"`));
    };
    const refusal = async (
      handler: (fixture: RunningFixture) => Handler,
      limits: { maxItems?: number; maxPageItems?: number; maxPages?: number; requestedPageItems: number },
      read: 'derCurves' | 'derPrograms',
    ): Promise<string> => {
      const { fixture, listHref } = await start(handler);
      const store = new MemorySessionStore();
      const resources = new ResourceClient({ transport: fixture.transport, store, ...limits });
      const failure = await resources[read](listHref).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CsipDiscoveryError);
      // A refused list leaves none of its pages in the store.
      expect(await store.loadResource(resources.canonicalHref(`${listHref}?l=${limits.requestedPageItems}`))).toBeUndefined();
      return (failure as Error).message;
    };

    const tooManyItems = { maxItems: 3, requestedPageItems: 2 };
    expect(await refusal(paged(4), tooManyItems, 'derCurves')).toBe('DERCurveList exceeded the 3-item limit');
    expect(await refusal(programs(4), tooManyItems, 'derPrograms')).toBe('DERProgramList exceeded the 3-item limit');

    const tooManyPages = { maxPages: 2, requestedPageItems: 1 };
    expect(await refusal(paged(3), tooManyPages, 'derCurves')).toBe('DERCurveList exceeded the 2-page limit');
    expect(await refusal(programs(3), tooManyPages, 'derPrograms')).toBe('DERProgramList exceeded the 2-page limit');

    // The server ignores the requested page size and answers with three items.
    const oversizedPage = (served: RunningFixture): Handler => (_request, response) => {
      response.writeHead(200, { etag: '"page"' });
      response.end(xml('DERCurveList', [1, 2, 3].map(id => curve(served, id)).join(''), ' all="3" results="3"'));
    };
    expect(await refusal(oversizedPage, { maxPageItems: 2, requestedPageItems: 2 }, 'derCurves'))
      .toBe('DERCurveList page exceeded the 2-item limit');
  });

  it('refuses a page above the response size limit of the transport', async () => {
    const { fixture, listHref } = await start(served => (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/sep+xml' });
      response.end(xml('DERCurveList', `<!-- ${'x'.repeat(1024 * 1024)} -->${curve(served, 1)}`, ' all="1" results="1"'));
    });
    const resources = new ResourceClient({ transport: fixture.transport, store: new MemorySessionStore() });
    await expect(resources.derCurves(listHref)).rejects.toMatchObject({ name: 'CsipResponseTooLargeError' });
  });

  it('refuses the whole list when one curve has wrong content', async () => {
    const { fixture, listHref } = await start(served => (_request, response) => {
      const wrong = `<DERCurve>${curveContent(2).replace(/<CurveData>.*<\/CurveData>/, '')}</DERCurve>`;
      response.writeHead(200, { etag: '"wrong"' });
      response.end(xml('DERCurveList', curve(served, 1) + wrong, ' all="2" results="2"'));
    });
    const store = new MemorySessionStore();
    const resources = new ResourceClient({ transport: fixture.transport, store });

    const failure = await resources.derCurves(listHref).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CsipDiscoveryError);
    expect((failure as Error).message).toBe(
      `invalid CSIP resource at ${resources.canonicalHref(`${listHref}?l=500`)}: DERCurve requires 1..10 CurveData points`,
    );
    expect(await store.loadResource(resources.canonicalHref(`${listHref}?l=500`))).toBeUndefined();
  });

  it('refuses a list on another origin without a request', async () => {
    const { fixture, requests } = await start(paged(1));
    const resources = new ResourceClient({ transport: fixture.transport, store: new MemorySessionStore() });
    await expect(resources.derCurves('https://other.example/derp/1/dc')).rejects.toBeInstanceOf(CsipDiscoveryError);
    expect(requests).toEqual([]);
  });
});

describe('DERCurveListLink on a DERProgram', () => {
  const fixtures: RunningFixture[] = [];
  afterEach(async () => Promise.all(fixtures.splice(0).map((fixture) => fixture.close())));

  /** A device with one assignment and one program, with or without a curve list link. */
  async function graph(curveLink: boolean) {
    const requests: string[] = [];
    let fixture!: RunningFixture;
    fixture = await startFixture((request, response) => {
      const { prefix } = fixture;
      const path = new URL(request.url ?? '/', 'http://fixture').pathname.slice(prefix.length);
      requests.push(path);
      const documents: Record<string, string> = {
        '/dcap': xml('DeviceCapability', link('EndDeviceListLink', `${prefix}/edev`), ' pollRate="60"'),
        '/edev': xml(
          'EndDeviceList',
          `<EndDevice href="${prefix}/edev/1"><lFDI>${DEVICE_ALPHA}</lFDI>${link('FunctionSetAssignmentsListLink', `${prefix}/edev/1/fsa`)}</EndDevice>`,
          ' all="1" results="1"',
        ),
        '/edev/1/fsa': xml(
          'FunctionSetAssignmentsList',
          `<FunctionSetAssignments href="${prefix}/edev/1/fsa/1"><mRID>FSA1</mRID>${link('DERProgramListLink', `${prefix}/derp`)}</FunctionSetAssignments>`,
          ' all="1" results="1"',
        ),
        '/derp': xml(
          'DERProgramList',
          `<DERProgram href="${prefix}/derp/1"><mRID>P1</mRID>${link('DefaultDERControlLink', `${prefix}/derp/1/dderc`)}`
          + `${link('DERControlListLink', `${prefix}/derp/1/derc`)}${curveLink ? link('DERCurveListLink', `${prefix}/derp/1/dc`) : ''}`
          + '<primacy>5</primacy></DERProgram>',
          ' all="1" results="1" pollRate="120"',
        ),
      };
      if (documents[path] === undefined) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/sep+xml' }).end(documents[path]);
    });
    fixtures.push(fixture);
    const store = new MemorySessionStore();
    const resources = new ResourceClient({ transport: fixture.transport, store });
    return { fixture, requests, store, resources };
  }

  it('is returned by derPrograms only when the program has it', async () => {
    const linked = await graph(true);
    const plain = await graph(false);

    const [withLink] = await linked.resources.derPrograms(`${linked.fixture.prefix}/derp`);
    const [without] = await plain.resources.derPrograms(`${plain.fixture.prefix}/derp`);

    expect(withLink).toStrictEqual({
      href: `${linked.fixture.prefix}/derp/1`, mRID: 'P1', primacy: 5,
      DefaultDERControlLink: `${linked.fixture.prefix}/derp/1/dderc`,
      DERControlListLink: `${linked.fixture.prefix}/derp/1/derc`,
      DERCurveListLink: `${linked.fixture.prefix}/derp/1/dc`,
      listPollRate: 120,
    });
    expect(without).toStrictEqual({
      href: `${plain.fixture.prefix}/derp/1`, mRID: 'P1', primacy: 5,
      DefaultDERControlLink: `${plain.fixture.prefix}/derp/1/dderc`,
      DERControlListLink: `${plain.fixture.prefix}/derp/1/derc`,
      listPollRate: 120,
    });
  });

  it('changes neither the assignment snapshot nor the requests of discovery', async () => {
    const snapshots: string[] = [];
    const requestLogs: string[][] = [];
    for (const curveLink of [true, false]) {
      const { fixture, requests, store, resources } = await graph(curveLink);
      const discovery = new AssignmentDiscovery({ resources, store });
      const snapshot = await discovery.reconcile(`${fixture.prefix}/dcap`, new Set([DEVICE_ALPHA]));
      expect(await store.loadAssignmentSnapshot()).toStrictEqual(snapshot);
      snapshots.push(JSON.stringify(snapshot).replaceAll(fixture.prefix, ''));
      requestLogs.push(requests);
    }
    expect(snapshots[0]).toBe(snapshots[1]);
    expect(JSON.parse(snapshots[0])).toStrictEqual({
      valid: true,
      devices: [{
        lFDI: DEVICE_ALPHA,
        href: '/edev/1',
        programs: [{
          defaultControlHref: '/derp/1/dderc', mRID: 'P1', href: '/derp/1', primacy: 5, controlListHref: '/derp/1/derc',
          listPollRate: 120, functionSetAssignmentMrid: 'FSA1', functionSetAssignmentHref: '/edev/1/fsa/1',
        }],
      }],
    });
    expect(requestLogs[0]).toEqual(['/dcap', '/edev', '/edev/1/fsa', '/derp']);
    expect(requestLogs[1]).toEqual(requestLogs[0]);
  });
});
