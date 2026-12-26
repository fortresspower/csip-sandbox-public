import legacy from './control-0.7.1.json';
import { parseDERControlResponse } from '@fortress-csip/protocol';
import { expect, it, vi } from 'vitest';
import {
  ControlPoller, CsipSession, MemorySessionStore, ResourceClient, queueControlResponse,
  type AssignmentSnapshot, type ControlIntent, type StoredControl, type ControlAdmissionResult, type ControlReconciliationResult,
} from '../src/index.js';
import { controlXml, MemoryTransport } from './control-helpers.js';

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const route = (controlListHref: string, primacy = 5) => ({ mRID: 'program', primacy, controlListHref });
const both: AssignmentSnapshot = {
  valid: true,
  devices: [{ lFDI: a, programs: [route('/first')] }, { lFDI: b, programs: [route('/second', 1)] }],
};
const first = { valid: true, devices: both.devices.slice(0, 1) };
const empty = { valid: true, devices: [] };

function event(mRID: string, fixedW = 100, currentStatus = 0, limits = '', responseRequired = '02') {
  const xml = controlXml({ mRID, fixedW, currentStatus, replyTo: '/reply', responseRequired });
  return xml.slice(xml.indexOf('<DERControl '), xml.indexOf('</DERControlList>'))
    .replace('</interval>', '</interval>' + limits);
}

function setup() {
  const transport = new MemoryTransport();
  const store = new MemorySessionStore();
  const resources = new ResourceClient({ store, transport });
  const dispatch = vi.fn(async (_intent: ControlIntent): Promise<ControlAdmissionResult> => ({ status: 'accepted' }));
  const sink = {
    dispatch,
    reconcile: vi.fn(async (_intent: ControlIntent): Promise<ControlReconciliationResult> => ({ status: 'accepted' })),
    async updateLifecycle() {},
  };
  let clock = 250;
  const options = { connectionId: 'test', resources, store, now: () => clock, sink };
  const session = () => new CsipSession(options);
  const poller = new ControlPoller(options);
  const serve = (href: string, ...items: string[]) => transport.getBodies.set(href, () =>
    `<DERControlList xmlns="urn:ieee:std:2030.5:ns" all="${items.length}" results="${items.length}">${items.join('')}</DERControlList>`);
  serve('/first', event('shared'));
  serve('/second', event('shared'));
  const responses = () => transport.requests.filter(r => r.method === 'POST').map(r => parseDERControlResponse(r.body!));
  return { session, poller, store, sink, dispatch, serve, responses, resources, setTime: (time: number) => { clock = time; } };
}

it('dispatches once to the union of recipients with the best priority across list addresses', async () => {
  const { session, dispatch } = setup();
  const result = await session().runOnce(both);
  expect(result.delivered).toMatchObject([{ assignedLFDIs: [a, b], programPrimacy: 1 }]);
  await session().runOnce(both);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it.each([[5, 1], [1, 5]])('chooses one recipient and the best primacy from %i and %i', async (left, right) => {
  const { poller } = setup();
  const programs = [route('/first', left), route('/first', right)];
  const result = await poller.poll({ valid: true, devices: [{ lFDI: a, programs }] });
  expect(result.intents).toMatchObject([{ assignedLFDIs: [a], programPrimacy: 1 }]);
});

it('refuses conflicting copies before saving either and dispatches unaffected events on both lists', async () => {
  const { session, serve, store } = setup();
  serve('/first', event('before'), event('shared'));
  serve('/second', event('shared', 200), event('after'));
  const result = await session().runOnce(both);
  expect(result.rejectedControlMrids).toEqual(['shared']);
  expect(result.delivered.map(intent => intent.wireMrid)).toEqual(['before', 'after']);
  expect((await store.listControls()).map(record => record.intent.wireMrid)).toEqual(['before', 'after']);
});

it('leaves an existing event untouched on revision without blocking a new event', async () => {
  const { session, serve, store } = setup();
  await session().runOnce(first);
  const [original] = await store.listControls();
  serve('/first', event('shared', 101, 2), event('new'));
  const result = await session().runOnce(first);
  expect(result.rejectedControlMrids).toEqual(['shared']);
  expect(result.delivered.map(intent => intent.wireMrid)).toEqual(['new']);
  expect(await store.loadControl(original.internalEventId)).toEqual(original);
});

it('holds a pending event while its routes disagree', async () => {
  const { session, serve, poller } = setup();
  await poller.poll(both);
  serve('/second', event('shared', 101), event('other'));
  expect((await session().runOnce(both)).delivered.map(i => i.wireMrid)).toEqual(['other']);
});

it.each([
  ['<randomizeStart>20</randomizeStart><randomizeDuration>30</randomizeDuration>', 549, true],
  ['<randomizeStart>20</randomizeStart><randomizeDuration>30</randomizeDuration>', 550, false],
  ['<randomizeStart>20</randomizeStart><randomizeDuration>-30</randomizeDuration>', 519, true],
  ['<randomizeDuration>30</randomizeDuration>', 529, true],
  ['<randomizeStart>-20</randomizeStart>', 500, false],
  ['', 500, false],
] as const)('observes removal for %s at %i only inside the latest possible window', async (limits, time, active) => {
  const { session, setTime, serve, responses } = setup();
  serve('/first', event('shared', 100, 0, limits));
  await session().runOnce(first);
  setTime(time);
  const result = await session().runOnce(empty);
  expect(result.lifecycleUpdates).toHaveLength(active ? 1 : 0);
  expect(responses().map(r => r.status)).toEqual(active ? [6] : []);
});

it.each(['02', '00'])('does not cancel a completed recipient with responseRequired %s', async flags => {
  const { session, serve, responses, setTime } = setup();
  serve('/first', event('shared', 100, 0, '<randomizeStart>20</randomizeStart>', flags));
  const shared = { valid: true, devices: [first.devices[0], { lFDI: b, programs: [route('/first')] }] };
  const current = session();
  const [intent] = (await current.runOnce(shared)).delivered;
  await current.recordOutcome(intent.internalEventId, 'completed', a);
  setTime(510);
  await current.flushResponses();
  const result = await session().runOnce(empty);
  expect(result.lifecycleUpdates).toMatchObject([{ assignedLFDIs: [b] }]);
  expect(responses().map(r => [r.endDeviceLFDI, r.status])).toEqual(flags === '02' ? [[a, 3], [b, 6]] : []);
});

it.each([[2, 6], [3, 6], [4, 7]])('holds status from an interrupted write until terminal status %i is durable', async (status, response) => {
  const { session, store, serve, responses } = setup();
  await session().runOnce(first);
  vi.spyOn(store, 'completeControlAdmission').mockImplementationOnce(async (_, effects) => {
    await store.saveResponseEffects(effects);
    throw new Error('interrupted control write');
  });
  if (status === 4) serve('/first', event('shared', 100, status));
  await expect(session().runOnce(status === 4 ? first : empty)).rejects.toThrow('interrupted control write');
  serve('/first', event('shared'));
  await session().runOnce(first);
  expect(responses()).toEqual([]);
  expect(await store.listPendingResponses()).toHaveLength(1);
  serve('/first', event('shared', 100, status));
  await session().runOnce(first);
  await session().runOnce(first);
  expect(responses().map(r => r.status)).toEqual([response]);
});

it('sends a durable partial cancellation while the remaining assignment is active, then the final cancellation', async () => {
  const { session, store, responses } = setup();
  const shared = { valid: true, devices: [first.devices[0], { lFDI: b, programs: [route('/first')] }] };
  await session().runOnce(shared);
  await session().runOnce(first);
  expect((await store.listControls())[0].lastStatus).toBe(0);
  expect(responses().map(r => [r.endDeviceLFDI, r.status])).toEqual([[b, 6]]);
  await session().runOnce(empty);
  expect(responses().map(r => [r.endDeviceLFDI, r.status])).toEqual([[b, 6], [a, 6]]);
});

it('does not queue a cancellation when the completion is still waiting to be sent', async () => {
  const { session, responses } = setup();
  const current = session();
  const [intent] = (await current.runOnce(first)).delivered;
  await current.recordOutcome(intent.internalEventId, 'completed', a);
  expect((await session().runOnce(empty)).lifecycleUpdates).toEqual([]);
  expect(responses().map(r => r.status)).toEqual([3]);
});

it('refuses different random limits for the same event and treats explicit zero as absent', async () => {
  const { poller, serve } = setup();
  serve('/second', event('shared', 100, 0, '<randomizeDuration>10</randomizeDuration>'));
  expect((await poller.poll(both)).intents).toEqual([]);
  serve('/second', event('shared', 100, 0, '<randomizeDuration>0</randomizeDuration>'));
  expect((await poller.poll(both)).intents).toMatchObject([{ assignedLFDIs: [a, b] }]);
});

it('keeps an interrupted cancellation from following a later completion', async () => {
  const { session, store, responses } = setup();
  const [intent] = (await session().runOnce(first)).delivered;
  vi.spyOn(store, 'completeControlAdmission').mockImplementationOnce(async (_, effects) => {
    await store.saveResponseEffects(effects);
    throw new Error('interrupted control write');
  });
  await expect(session().runOnce(empty)).rejects.toThrow('interrupted control write');
  await session().recordOutcome(intent.internalEventId, 'completed', a);
  await session().runOnce(empty);
  expect(responses().map(r => r.status)).toEqual([3]);
});

it('skips a lifecycle retry if the recipient completed after a failed update', async () => {
  const { session, sink } = setup();
  const update = vi.spyOn(sink, 'updateLifecycle').mockRejectedValueOnce(new Error('unavailable'));
  const [intent] = (await session().runOnce(first)).delivered;
  expect((await session().runOnce(empty)).failedLifecycleUpdates).toBe(1);
  await session().recordOutcome(intent.internalEventId, 'completed', a);
  expect((await session().runOnce(empty)).lifecycleUpdates).toEqual([]);
  expect(update).toHaveBeenCalledTimes(1);
});

it.each([['superseded', 7], ['cancelled', 6]] as const)(
  'sends a host-reported %s once for one recipient of an active control',
  async (outcome, status) => {
    const { session, serve, responses } = setup();
    for (const href of ['/first', '/second']) serve(href, event('shared', 100, 1));
    const [intent] = (await session().runOnce(both)).delivered;
    await session().recordOutcome(intent.internalEventId, outcome, b);
    expect(await session().flushResponses()).toEqual({ sent: 1, failed: 0 });
    await session().recordOutcome(intent.internalEventId, outcome, b);
    await session().runOnce(both);
    expect(responses().map(r => [r.endDeviceLFDI, r.status])).toEqual([[b, status]]);
  },
);

it('lets the host confirm an interrupted departure once under the same response ID', async () => {
  const { session, store, responses } = setup();
  const [intent] = (await session().runOnce(first)).delivered;
  vi.spyOn(store, 'completeControlAdmission').mockImplementationOnce(async (_, effects) => {
    await store.saveResponseEffects(effects);
    throw new Error('interrupted control write');
  });
  await expect(session().runOnce(empty)).rejects.toThrow('interrupted control write');
  await session().runOnce(first);
  expect(responses()).toEqual([]);
  const [held] = await store.listPendingResponses();
  await session().recordOutcome(intent.internalEventId, 'cancelled', a);
  expect(await session().flushResponses()).toEqual({ sent: 1, failed: 0 });
  expect((await store.loadResponseEffect(held.id))?.sent).toBe(true);
  await session().recordOutcome(intent.internalEventId, 'cancelled', a);
  await session().runOnce(empty);
  expect(responses().map(r => r.status)).toEqual([6]);
});

it('sends an older stored cancellation with no origin while the event is active', async () => {
  const { session, store, responses } = setup();
  const [{ internalEventId, wireMrid }] = (await session().runOnce(first)).delivered;
  await store.saveResponseEffect({
    id: [internalEventId, a, 6].join('\0'),
    internalEventId,
    href: '/reply',
    response: { createdDateTime: 250, endDeviceLFDI: a, status: 6, subject: wireMrid },
    sent: false,
  });
  await session().flushResponses();
  await session().flushResponses();
  expect(responses().map(r => r.status)).toEqual([6]);
});

it('does not resend a delivered poll cancellation when the host reports it', async () => {
  const { session, responses } = setup();
  const [intent] = (await session().runOnce(first)).delivered;
  await session().runOnce(empty);
  await session().recordOutcome(intent.internalEventId, 'cancelled', a);
  await session().flushResponses();
  expect(responses().map(r => r.status)).toEqual([6]);
});

it('drops unknown recipients before the first dispatch and persists the reduced intent', async () => {
  const { session, poller, store, dispatch, responses } = setup();
  await poller.poll(both);
  let saved: StoredControl | undefined;
  dispatch.mockImplementationOnce(async intent => {
    saved = await store.loadControl(intent.internalEventId);
    return { status: 'accepted' };
  });
  await session().runOnce({ ...first, unknownLFDIs: [b] });
  expect(saved?.intent.assignedLFDIs).toEqual([a]);
  expect(responses()).toEqual([]);
});

it.each([0, 2])('reconciles the exact uncertain intent with an unknown recipient at status %i', async status => {
  const { session, dispatch, sink, serve } = setup();
  dispatch.mockRejectedValueOnce(new Error('unknown admission'));
  await session().runOnce(both);
  serve('/first', event('shared', 100, status));
  const result = await session().runOnce({ ...first, unknownLFDIs: [b] });
  expect(sink.reconcile).toHaveBeenCalledWith(dispatch.mock.calls[0][0]);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(result.lifecycleUpdates.map(u => u.assignedLFDIs)).toEqual(status ? [[a, b]] : []);
});

it('retries only known recipients when the original dispatch was not admitted', async () => {
  const { session, sink, dispatch } = setup();
  dispatch.mockRejectedValueOnce(new Error('unknown admission'));
  await session().runOnce(both);
  sink.reconcile.mockResolvedValueOnce({ status: 'not-admitted' });
  await session().runOnce({ ...first, unknownLFDIs: [b] });
  expect(dispatch.mock.calls.map(([intent]) => intent.assignedLFDIs)).toEqual([[a, b], [a]]);
});

it('settles a pending departure even if the remaining device rejects admission', async () => {
  const { session, poller, dispatch, responses } = setup();
  await poller.poll(both);
  dispatch.mockResolvedValueOnce({ status: 'terminal-rejected' });
  await session().runOnce(first);
  expect(responses().map(r => [r.endDeviceLFDI, r.status]).sort()).toEqual([[a, 252], [b, 6]]);
});

it('reads a randomized 0.7.1 control and honors its cancellation without dispatching again', async () => {
  const { session, store, dispatch, serve, responses } = setup();
  await store.saveControl(legacy as StoredControl);
  for (const status of [0, 2, 2]) {
    serve('/first', event('shared', 100, status, '<randomizeStart>30</randomizeStart>'));
    expect((await session().runOnce(first)).rejectedControlMrids).toBeUndefined();
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(responses().map(r => r.status)).toEqual([6]);
});

it('accepts a late host outcome for a departed device and sends only one final response', async () => {
  const { session, poller, responses, store } = setup();
  const [intent] = (await session().runOnce(both)).delivered;
  await poller.poll(first);
  await session().recordOutcome(intent.internalEventId, 'completed', b);
  await session().runOnce(first);
  await session().recordOutcome(intent.internalEventId, 'cancelled', b);
  await session().flushResponses();
  expect(responses().map(r => [r.endDeviceLFDI, r.status])).toEqual([[b, 3]]);
  expect(await store.listPendingResponses()).toEqual([]);
});

it.each([
  ['completed', 3], ['declined', 4], ['cancelled', 6], ['superseded', 7],
  ['no_participation', 10], ['rejected', 252], ['failed', 253],
] as const)('keeps %s final for one device across restart', async (outcome, status) => {
  const { session, responses } = setup();
  const [intent] = (await session().runOnce(both)).delivered;
  await session().recordOutcome(intent.internalEventId, outcome, b);
  await session().recordOutcome(intent.internalEventId, 'failed', b);
  await session().flushResponses();
  const result = await session().runOnce(empty);
  expect(result.lifecycleUpdates).toMatchObject([{ assignedLFDIs: [a] }]);
  expect(responses().map(r => [r.endDeviceLFDI, r.status])).toEqual([[b, status], [a, 6]]);
});

it.each(['completed', 'superseded'] as const)('preserves silent %s recorded while dispatch is in progress', async outcome => {
  const { session, serve, dispatch } = setup();
  for (const href of ['/first', '/second']) serve(href, event('shared', 100, 0, '', '00'));
  dispatch.mockImplementationOnce(async intent => {
    await session().recordOutcome(intent.internalEventId, outcome, a);
    return { status: 'accepted' };
  });
  await session().runOnce(both);
  expect((await session().runOnce(empty)).lifecycleUpdates).toMatchObject([{ assignedLFDIs: [b] }]);
});

it('dispatches a pending grid event inside its extension and only cancels on loss of the program', async () => {
  const { session, poller, serve, setTime } = setup();
  serve('/first', event('shared', 100, 0, '<randomizeDuration>30</randomizeDuration>')
    .replace('<opModFixedW>100</opModFixedW>', '<opModVoltVar href="/curve"/>'));
  await poller.poll(first);
  setTime(505);
  expect((await session().runOnce(first)).delivered).toHaveLength(1);
  serve('/first');
  expect((await session().runOnce(first)).lifecycleUpdates).toEqual([]);
  expect((await session().runOnce(empty)).lifecycleUpdates).toHaveLength(1);
});

it('does not infer a departure from a missing event at its nominal end', async () => {
  const { session, serve, setTime } = setup();
  for (const href of ['/first', '/second']) serve(href, event('shared', 100, 0, '<randomizeStart>30</randomizeStart>'));
  await session().runOnce(both);
  setTime(500);
  serve('/first');
  expect((await session().runOnce(first)).lifecycleUpdates).toMatchObject([{ assignedLFDIs: [b] }]);
});

it('never answers for an unknown pending recipient even when the event is cancelled', async () => {
  const { session, poller, serve, responses } = setup();
  await poller.poll(both);
  serve('/first', event('shared', 100, 2));
  await session().runOnce({ ...first, unknownLFDIs: [b] });
  expect(responses().map(r => [r.endDeviceLFDI, r.status])).toEqual([[a, 6]]);
});

it('preserves concurrent silent outcomes during admission', async () => {
  const { session, serve, dispatch } = setup();
  for (const href of ['/first', '/second']) serve(href, event('shared', 100, 0, '', '00'));
  const current = session();
  dispatch.mockImplementationOnce(async intent => {
    await Promise.all([a, b].map(id => current.recordOutcome(intent.internalEventId, 'completed', id)));
    return { status: 'accepted' };
  });
  await current.runOnce(both);
  expect((await session().runOnce(empty)).lifecycleUpdates).toEqual([]);
});

it('accepts a late report when an older store retained only the departure response', async () => {
  const { session, store, responses } = setup();
  const [intent] = (await session().runOnce(both)).delivered;
  await session().runOnce(first);
  const [{ removedLFDIs, ...old }] = await store.listControls();
  await store.saveControl(old);
  await session().recordOutcome(intent.internalEventId, 'completed', b);
  await session().flushResponses();
  expect(responses().map(r => r.status)).toEqual([6]);
});

it('lets a completion replace an unattempted cancellation while another POST runs', async () => {
  const { session, resources, poller, responses } = setup();
  const [intent] = (await session().runOnce(both)).delivered;
  await session().recordOutcome(intent.internalEventId, 'started', a);
  const post = resources.postControlResponse.bind(resources);
  vi.spyOn(resources, 'postControlResponse').mockImplementationOnce(async (href, response) => {
    await poller.poll(first);
    await session().recordOutcome(intent.internalEventId, 'completed', b);
    return post(href, response);
  });
  await session().flushResponses();
  await session().flushResponses();
  expect(responses().map(r => [r.endDeviceLFDI, r.status])).toEqual([[a, 2], [b, 3]]);
});

it.each([[2, 6], [4, 7]])('delivers a stored lifecycle update even with an unmarked status %i response', async (status, response) => {
  const { session, store, poller, serve, sink, responses } = setup();
  const update = vi.spyOn(sink, 'updateLifecycle');
  await store.saveControl(legacy as StoredControl);
  serve('/first', event('shared', 100, status));
  await poller.poll(first);
  const [{ origin, ...unmarked }] = await store.listPendingResponses();
  await store.saveResponseEffect(unmarked);
  await session().runOnce(first);
  await session().runOnce(first);
  expect(update).toHaveBeenCalledTimes(1);
  expect(responses().map(r => r.status)).toEqual([response]);
});

it.each([505, 535])('withdraws an undispatched event missing after its nominal end at %i', async time => {
  const { session, serve, dispatch, poller, setTime, store } = setup();
  serve('/first', event('shared', 100, 0, '<randomizeDuration>30</randomizeDuration>'));
  await poller.poll(first);
  serve('/first');
  setTime(time);
  await session().runOnce(first);
  expect(dispatch).not.toHaveBeenCalled();
  expect((await store.listControls())[0].admissionState).toBe('withdrawn');
});

it('sends only one final response when the host reports during the cancellation POST', async () => {
  const { session, resources, poller, responses } = setup();
  const [intent] = (await session().runOnce(both)).delivered;
  await poller.poll(first);
  const post = resources.postControlResponse.bind(resources);
  let reported: Promise<number> | undefined;
  vi.spyOn(resources, 'postControlResponse').mockImplementationOnce(async (href, response) => {
    reported = session().recordOutcome(intent.internalEventId, 'completed', b);
    return post(href, response);
  });
  await session().flushResponses();
  await reported;
  await session().flushResponses();
  expect(responses().map(r => r.status)).toEqual([6]);
});

it('drops late starts for a closed recipient without blocking other devices', async () => {
  const { session, responses, store } = setup();
  const [intent] = (await session().runOnce(both)).delivered;
  await session().runOnce(first);
  await session().recordOutcome(intent.internalEventId, 'started', b);
  await session().recordOutcome(intent.internalEventId, 'started', a);
  expect((await store.listPendingResponses()).map(e => e.response.endDeviceLFDI)).toEqual([a]);
  await session().flushResponses();
  expect(responses().map(r => [r.endDeviceLFDI, r.status])).toEqual([[b, 6], [a, 2]]);
});

it('does not queue an acceptance after a final response in an older store', async () => {
  const { session, store } = setup();
  const intent = { ...legacy.intent, responseRequired: '03' };
  await store.saveControl({ ...legacy, intent } as StoredControl);
  await session().recordOutcome(intent.internalEventId, 'completed', a);
  await session().flushResponses();
  expect(await session().recordOutcome(intent.internalEventId, 'accepted', a)).toBe(0);
});

it('checks the same final state through the direct response queue and concurrent flushes', async () => {
  const { session, store, responses } = setup();
  const [intent] = (await session().runOnce(first)).delivered;
  await queueControlResponse(store, intent, 3, 250);
  await Promise.all([session().flushResponses(), session().flushResponses()]);
  expect(await queueControlResponse(store, intent, 2, 251)).toBe(0);
  expect(responses().map(r => r.status)).toEqual([3]);
});

it('does not let a late start suppress an owed lifecycle retry', async () => {
  const { session, sink, responses } = setup();
  const update = vi.spyOn(sink, 'updateLifecycle').mockRejectedValueOnce(new Error('unavailable'));
  const [intent] = (await session().runOnce(first)).delivered;
  await session().runOnce(empty);
  await session().recordOutcome(intent.internalEventId, 'started', a);
  await session().runOnce(empty);
  expect(update).toHaveBeenCalledTimes(2);
  expect(responses().map(r => r.status)).toEqual([6]);
});

it('honors a sent terminal response when a different final effect is still in the store', async () => {
  const { session, store, responses } = setup();
  const [intent] = (await session().runOnce(first)).delivered;
  await session().recordOutcome(intent.internalEventId, 'completed', a);
  await session().flushResponses();
  await store.saveResponseEffect({
    id: [intent.internalEventId, a, 7].join('\0'), internalEventId: intent.internalEventId,
    href: '/reply', sent: false,
    response: { createdDateTime: 251, endDeviceLFDI: a, status: 7, subject: intent.wireMrid },
  });
  await session().flushResponses();
  expect(responses().map(r => r.status)).toEqual([3]);
  expect(await store.listPendingResponses()).toEqual([]);
});

it('still settles the host after an unmarked sent final without queuing another response', async () => {
  const { store, session, poller, sink } = setup();
  const [intent] = (await session().runOnce(first)).delivered;
  await store.saveResponseEffect({
    id: [intent.internalEventId, a, 7].join('\0'), internalEventId: intent.internalEventId,
    href: '/reply', sent: true,
    response: { createdDateTime: 250, endDeviceLFDI: a, status: 7, subject: intent.wireMrid },
  });
  const update = vi.spyOn(sink, 'updateLifecycle');
  await poller.poll(empty);
  expect(await store.listPendingResponses()).toEqual([]);
  await session().runOnce(empty);
  expect(update).toHaveBeenCalledTimes(1);
});

it.each(['', '<randomizeStart>20</randomizeStart>', '<randomizeDuration>30</randomizeDuration>'])(
  'writes the 0.7.1 fingerprint and still detects a change to the random limits %s', async limits => {
    const { session, store, serve } = setup();
    serve('/first', event('shared', 100, 0, limits));
    await session().runOnce(first);
    expect((await store.listControls())[0].materialFingerprint).toBe(legacy.materialFingerprint);
    const changed = { valid: true, devices: [{ lFDI: a, programs: [route('/first', 9)] }] };
    expect((await session().runOnce(changed)).rejectedControlMrids).toBeUndefined();
    serve('/first', event('shared', 100, 0, limits ? '' : '<randomizeStart>10</randomizeStart>'));
    expect((await session().runOnce(changed)).rejectedControlMrids).toEqual(['shared']);
  },
);

it('retains the program priority when a cancelled event first appears without recipients', async () => {
  const { poller, store, serve } = setup();
  serve('/first', event('shared', 100, 2));
  await poller.poll({ valid: true, devices: [{ ...first.devices[0], eligible: false }] });
  expect(await store.listControls()).toMatchObject([{ intent: { assignedLFDIs: [], programPrimacy: 5 } }]);
});
