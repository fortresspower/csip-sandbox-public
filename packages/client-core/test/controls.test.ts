import { describe, expect, it } from 'vitest';
import {
  ControlPoller,
  MemorySessionStore,
  ResourceClient,
  type AssignmentSnapshot,
} from '../src/index.js';
import { controlXml, MemoryTransport } from './control-helpers.js';

const DEVICE_ALPHA = '1111111111111111111111111111111111111111';
const DEVICE_BETA = '2222222222222222222222222222222222222222';

const snapshot: AssignmentSnapshot = {
  valid: true,
  devices: [
    {
      lFDI: DEVICE_ALPHA,
      programs: [
        { mRID: 'alpha', primacy: 1, controlListHref: '/feeds/alpha' },
        { mRID: 'beta', primacy: 7, controlListHref: '/feeds/beta' },
      ],
    },
    {
      lFDI: DEVICE_BETA,
      programs: [{ mRID: 'beta', primacy: 7, controlListHref: '/feeds/beta' }],
    },
  ],
};

describe('control polling', () => {
  it('preserves route, primacy, assignments, response flags, and discovered poll rates', async () => {
    const transport = new MemoryTransport();
    transport.getBodies.set('/feeds/alpha', () => controlXml({
      mRID: 'event-alpha', fixedW: -1200, responseRequired: '03', replyTo: '/responses/alpha', pollRate: 19,
    }));
    transport.getBodies.set('/feeds/beta', () => controlXml({
      mRID: 'event-beta', fixedW: -800, responseRequired: '00', pollRate: 41,
    }));
    class CountingStore extends MemorySessionStore {
      controlWrites = 0;
      override async saveControl(control: Parameters<MemorySessionStore['saveControl']>[0]) {
        this.controlWrites += 1;
        await super.saveControl(control);
      }
    }
    const store = new CountingStore();
    const resources = new ResourceClient({ transport, store });
    const poller = new ControlPoller({ connectionId: 'partner-a', resources, store, now: () => 250 });

    const result = await poller.poll(snapshot);
    expect(result.pollRates).toEqual([
      { controlListHref: '/feeds/alpha', seconds: 19 },
      { controlListHref: '/feeds/beta', seconds: 41 },
    ]);
    expect(result.intents).toHaveLength(2);
    expect(result.intents[0]).toMatchObject({
      connectionId: 'partner-a', wireMrid: 'event-alpha', programMrid: 'alpha', programPrimacy: 1,
      assignedLFDIs: [DEVICE_ALPHA], replyTo: '/responses/alpha', responseRequired: '03',
      interval: { start: 200, duration: 300 }, control: { opModFixedW: -1200 },
    });
    expect(result.intents[1]).toMatchObject({
      wireMrid: 'event-beta', programMrid: 'beta', programPrimacy: 7, assignedLFDIs: [DEVICE_ALPHA, DEVICE_BETA],
    });
    expect(result.intents[0].internalEventId).not.toBe(result.intents[1].internalEventId);
    expect(await store.listPendingResponses()).toEqual([]);
    expect(store.controlWrites).toBe(2);

    expect((await poller.poll(snapshot)).intents).toEqual([]);
    expect(store.controlWrites, 'an unchanged poll must not rewrite durable controls').toBe(2);
    const restarted = new ControlPoller({ connectionId: 'partner-a', resources, store, now: () => 251 });
    expect((await restarted.poll(snapshot)).intents).toEqual([]);
  });

  it('emits status-only lifecycle updates and rejects an in-place material revision', async () => {
    const transport = new MemoryTransport();
    let status = 0;
    let fixedW = -1200;
    transport.getBodies.set('/feeds/alpha', () => controlXml({
      mRID: 'event-alpha', fixedW, currentStatus: status, responseRequired: '03', replyTo: '/responses/alpha',
    }));
    transport.getBodies.set('/feeds/beta', () => '<DERControlList xmlns="urn:ieee:std:2030.5:ns" all="0" results="0"/>');
    const store = new MemorySessionStore();
    const poller = new ControlPoller({
      connectionId: 'partner-a',
      resources: new ResourceClient({ transport, store }),
      store,
      now: () => 250,
    });

    const [pending] = (await poller.poll(snapshot)).intents;
    status = 2;
    const cancelled = await poller.poll(snapshot);
    expect(cancelled.intents).toEqual([]);
    expect(cancelled.lifecycleUpdates).toEqual([]);
    expect((await store.listPendingResponses()).map((effect) => effect.response.status)).toEqual([6]);
    expect(await store.loadControl(pending.internalEventId)).toMatchObject({ admissionState: 'withdrawn' });

    fixedW = -1300;
    expect((await poller.poll(snapshot)).rejectedControlMrids).toEqual([pending.wireMrid]);
    expect(await store.loadControl(pending.internalEventId))
      .toMatchObject({ materialFingerprint: expect.any(String), lastStatus: 2 });
  });

  it('scopes identical wire mRIDs to their partner connection', async () => {
    const transport = new MemoryTransport();
    transport.getBodies.set('/feeds/alpha', () => controlXml({ mRID: 'shared', fixedW: 1 }));
    transport.getBodies.set('/feeds/beta', () => '<DERControlList xmlns="urn:ieee:std:2030.5:ns" all="0" results="0"/>');
    const storeA = new MemorySessionStore();
    const storeB = new MemorySessionStore();
    const [a] = (await new ControlPoller({
      connectionId: 'partner-a', resources: new ResourceClient({ transport, store: storeA }), store: storeA, now: () => 250,
    }).poll(snapshot)).intents;
    const [b] = (await new ControlPoller({
      connectionId: 'partner-b', resources: new ResourceClient({ transport, store: storeB }), store: storeB, now: () => 250,
    }).poll(snapshot)).intents;
    expect(a.internalEventId).not.toBe(b.internalEventId);
  });

  it('stands down an active control when its assignment is removed and never retargets the same mRID', async () => {
    const transport = new MemoryTransport();
    transport.getBodies.set('/feeds/alpha', () => controlXml({
      mRID: 'moving-control', fixedW: -1200, responseRequired: '03', replyTo: '/responses/alpha',
    }));
    transport.getBodies.set('/feeds/beta', () => '<DERControlList xmlns="urn:ieee:std:2030.5:ns" all="0" results="0"/>');
    const store = new MemorySessionStore();
    const poller = new ControlPoller({
      connectionId: 'partner-a',
      resources: new ResourceClient({ transport, store }),
      store,
      now: () => 250,
    });
    const first = await poller.poll(snapshot);
    expect(first.intents[0].assignedLFDIs).toEqual([DEVICE_ALPHA]);

    const moved: AssignmentSnapshot = {
      valid: true,
      devices: [{
        lFDI: DEVICE_BETA,
        programs: [{ mRID: 'alpha', primacy: 1, controlListHref: '/feeds/alpha' }],
      }],
    };
    const removed = await poller.poll(moved);
    expect(removed.intents).toEqual([]);
    expect(removed.lifecycleUpdates).toEqual([]);
    expect((await store.listPendingResponses()).map((effect) => effect.response.status)).toEqual([6]);
    expect(await store.loadControl(first.intents[0].internalEventId))
      .toMatchObject({ admissionState: 'withdrawn' });
  });

  it('rejects reserved response flags and invalid event status before dispatch', async () => {
    const transport = new MemoryTransport();
    transport.getBodies.set('/feeds/alpha', () => controlXml({
      mRID: 'bad-flags', fixedW: 1, responseRequired: '80', replyTo: '/responses',
    }));
    transport.getBodies.set('/feeds/beta', () => '<DERControlList xmlns="urn:ieee:std:2030.5:ns" all="0" results="0"/>');
    const store = new MemorySessionStore();
    const poller = new ControlPoller({
      connectionId: 'partner-a', resources: new ResourceClient({ transport, store }), store,
    });
    expect((await poller.poll(snapshot)).unresolvedLFDIs).toEqual([DEVICE_ALPHA]);

    transport.getBodies.set('/feeds/alpha', () => controlXml({ mRID: 'bad-status', fixedW: 1, currentStatus: 9 }));
    expect((await poller.poll(snapshot)).unresolvedLFDIs).toEqual([DEVICE_ALPHA]);
    expect(await store.listPendingControls()).toEqual([]);
  });
});
