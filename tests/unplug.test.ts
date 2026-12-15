// Abbau eines Kanalzugs mit offenem Send: Der Abgriff (Panner-Ausgang) ist dann schon ganz
// abgeklemmt. Chrome wirft bei disconnect(ziel) auf eine fehlende Verbindung; das brach früher
// das Abspielen ab ("Failed to execute 'disconnect' on 'AudioNode'").
import { describe, expect, it, vi } from 'vitest';
import { ChannelSends } from '../src/audio/auxbus';
import { unplug } from '../src/audio/unplug';

/** Knoten mit Chrome-Verhalten: disconnect(ziel) wirft, wenn ziel nicht verbunden ist */
function strictNode() {
  const outs = new Set<unknown>();
  const n = {
    gain: { value: 0, setTargetAtTime() {} },
    outs,
    connect(to: unknown) {
      outs.add(to);
      return to;
    },
    disconnect(to?: unknown) {
      if (to === undefined) return outs.clear();
      if (!outs.delete(to)) throw new DOMException("Failed to execute 'disconnect' on 'AudioNode': the given destination is not connected.", 'InvalidAccessError');
    },
  };
  return n;
}

describe('unplug', () => {
  it('trennt eine bestehende Verbindung', () => {
    const a = strictNode();
    const b = strictNode();
    a.connect(b);
    unplug(a as unknown as AudioNode, b as unknown as AudioNode, 'Test');
    expect(a.outs.size).toBe(0);
  });

  it('wirft nicht, wenn schon getrennt', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a = strictNode();
    expect(() => unplug(a as unknown as AudioNode, strictNode() as unknown as AudioNode, 'Test')).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('Kanalzug mit offenem Post-Send lässt sich abbauen, nachdem der Panner abgeklemmt ist', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = { currentTime: 0, createGain: () => strictNode() } as unknown as BaseAudioContext;
    const pre = strictNode();
    const post = strictNode();
    const ret = strictNode();
    const sends = new ChannelSends(ctx, pre as unknown as AudioNode, post as unknown as AudioNode, [ret as unknown as AudioNode]);
    sends.apply([{ level: -6, pre: false }], false);
    expect(sends.openCount).toBe(1);
    // disposeChannel: erst der Panner (alle Ausgänge weg), dann die Sends
    post.disconnect();
    expect(() => sends.dispose()).not.toThrow();
    warn.mockRestore();
  });
});
