/**
 * Transitions + karaoke captions (from an .srt file).
 *   npx khepri render examples/captions/video.tsx -o captions.mp4 --size all
 */

import { defineComposition, iris, paginate, parseSubtitles, slide, wipe } from '@khepri-video/core';
import { loadInter } from '@khepri-video/fonts';
import { AbsoluteFill, Captions, mountReact, TransitionSeries, useTime } from '@khepri-video/react';
import srt from './subtitles.srt';

const captions = paginate(parseSubtitles(srt), { maxChars: 24 });
const any = { '~standard': { version: 1 as const, vendor: 'none', validate: (v: unknown) => ({ value: v }) } };

const composition = defineComposition({
  id: 'captions',
  schema: any,
  defaultProps: {},
  fps: 30,
  durationInFrames: 180,
  size: ['16:9', '9:16'],
});

function Scene({ color, label }: { color: string; label: string }) {
  const t = useTime();
  return (
    <AbsoluteFill style={{ background: color, display: 'grid', placeItems: 'center' }}>
      <div style={{ fontSize: 160, fontWeight: 800, color: '#ffffffdd', transform: `rotate(${t * 8}deg)` }}>{label}</div>
    </AbsoluteFill>
  );
}

function Video() {
  return (
    <AbsoluteFill style={{ fontFamily: 'Inter', background: '#000' }}>
      <TransitionSeries>
        <TransitionSeries.Sequence name="Scene 1" durationInFrames={70}>
          <Scene color="#1b4d89" label="𓆣 1" />
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition durationInFrames={18} presentation={slide('left')} />
        <TransitionSeries.Sequence name="Scene 2" durationInFrames={70}>
          <Scene color="#7a1f5c" label="2" />
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition durationInFrames={18} presentation={wipe('up')} />
        <TransitionSeries.Sequence name="Scene 3" durationInFrames={56}>
          <Scene color="#b35a00" label="3" />
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition durationInFrames={20} presentation={iris()} />
        <TransitionSeries.Sequence name="Scene 4" durationInFrames={40}>
          <Scene color="#0f6b4f" label="4" />
        </TransitionSeries.Sequence>
      </TransitionSeries>
      <AbsoluteFill style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'center', paddingBottom: '12%' }}>
        <Captions
          captions={captions}
          style={{ fontSize: 64, fontWeight: 800, textAlign: 'center', maxWidth: '85%', textShadow: '0 4px 20px #000' }}
          pastStyle={{ color: '#fff' }}
          activeStyle={{ color: '#ffb000' }}
          futureStyle={{ color: '#ffffff55' }}
        />
      </AbsoluteFill>
    </AbsoluteFill>
  );
}

mountReact(composition, Video, { setup: () => loadInter() });
