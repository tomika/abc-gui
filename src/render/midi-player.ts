/**
 * Minimal MIDI playback wrapper around `abcjs.synth.CreateSynth`. The player
 * is lazy: the synth is created / re-primed only when the user presses play,
 * and is discarded whenever the score is re-rendered so it never gets out of
 * sync with the current tune.
 */

import abcjs from "abcjs";
import type { NoteMapTrack, SynthOptions } from "abcjs";
import { synthOptions as filterSynthOptions } from "../parser/options.js";

interface MidiBufferLike {
  millisecondsPerMeasure: number;
  meterSize: number;
  flattened: { totalDuration: number };
  init(params: {
    visualObj: unknown;
    audioContext?: AudioContext;
    millisecondsPerMeasure?: number;
    options?: SynthOptions;
  }): Promise<unknown>;
  prime(): Promise<unknown>;
  start(): void;
  stop(): number;
  getAudioBuffer(): AudioBuffer | undefined;
  seek(position: number, units?: "seconds" | "beats" | "percent"): void;
  getIsRunning(): boolean;
}

interface SynthApi {
  synth?: {
    CreateSynth?: { new (): MidiBufferLike };
    supportsAudio?: () => boolean;
    activeAudioContext?: () => AudioContext;
  };
}

export interface PlayOptions {
  /** character offset of the note to start from (inclusive). When omitted
   *  or when no matching event is found, playback starts from the top. */
  startChar?: number;
  /** Document-level abcjs audio options (including swing). */
  synthOptions?: SynthOptions;
}

const DEFAULT_SYNTH_OPTIONS: SynthOptions = {};

export class MidiPlayer {
  private buffer: MidiBufferLike | null = null;
  private preparedFor: unknown = null;
  private audioContext: AudioContext | null = null;
  private preparedOptions: SynthOptions | null = null;
  private sourceTiming: SourceTiming[] = [];
  private playbackFrame: number | null = null;
  private generation = 0;

  constructor(
    private readonly onPosition: (startChars: readonly number[]) => void = () => {},
    private readonly onEnded: () => void = () => {}
  ) {}

  /** Return true when the browser environment supports audio playback. */
  static isSupported(): boolean {
    const api = abcjs as unknown as SynthApi;
    if (!api.synth?.CreateSynth) return false;
    if (typeof api.synth.supportsAudio === "function") {
      return api.synth.supportsAudio();
    }
    return typeof window !== "undefined" && (
      typeof (window as typeof window & { AudioContext?: unknown }).AudioContext !== "undefined" ||
      typeof (window as typeof window & { webkitAudioContext?: unknown }).webkitAudioContext !==
        "undefined"
    );
  }

  isPlaying(): boolean {
    return this.buffer ? this.buffer.getIsRunning() : false;
  }

  /** Called by the owner whenever the score is re-rendered. Any in-flight
   *  playback is aborted and the prepared buffer is invalidated. */
  invalidate(): void {
    this.stop();
    this.buffer = null;
    this.preparedFor = null;
    this.preparedOptions = null;
    this.sourceTiming = [];
  }

  async play(tune: unknown, opts: PlayOptions = {}): Promise<void> {
    if (!tune) throw new Error("No tune available to play");
    const api = abcjs as unknown as SynthApi;
    const Synth = api.synth?.CreateSynth;
    if (!Synth) throw new Error("abcjs.synth.CreateSynth not available");
    const generation = ++this.generation;
    const synthOptions = opts.synthOptions ?? DEFAULT_SYNTH_OPTIONS;
    this.clearPosition();

    // Stop any existing playback first; seeking before start() is the
    // abcjs-supported way to begin from an offset.
    if (this.buffer && this.buffer.getIsRunning()) {
      this.buffer.stop();
    }

    if (!this.audioContext) {
      const Ctor =
        (window as typeof window & { AudioContext?: typeof AudioContext }).AudioContext ||
        (window as typeof window & {
          webkitAudioContext?: typeof AudioContext;
        }).webkitAudioContext;
      if (!Ctor) throw new Error("Web Audio API not available");
      this.audioContext = new Ctor();
    }
    if (this.audioContext.state === "suspended") {
      await this.audioContext.resume();
    }
    if (generation !== this.generation) return;

    if (!this.buffer || this.preparedFor !== tune || this.preparedOptions !== synthOptions) {
      const buffer = new Synth();
      this.buffer = buffer;
      this.preparedFor = null;
      this.sourceTiming = [];
      // abcjs appends repeat timings to source elements. Discard the previous
      // synthesis annotations before rebuilding with different options.
      for (const voice of sourceVoices(tune)) {
        for (const element of voice) {
          delete element.currentTrackWholeNotes;
          delete element.currentTrackMilliseconds;
        }
      }
      let noteMap: NoteMapTrack[] = [];
      const options = filterSynthOptions(synthOptions as Record<string, unknown>);
      await buffer.init({
        visualObj: tune,
        audioContext: this.audioContext,
        millisecondsPerMeasure: missingMeterMeasureTime(tune, options),
        // Let abcjs derive tempo so document options such as qpm also work.
        options: {
          ...options,
          sequenceCallback: (tracks) => {
            // abcjs calls this after applying swing. Use the actual audio
            // events when starting playback from a selected note.
            noteMap = tracks;
            return tracks;
          }
        }
      });
      if (generation !== this.generation) return;
      await buffer.prime();
      if (generation !== this.generation) return;
      this.preparedFor = tune;
      this.preparedOptions = synthOptions;
      this.sourceTiming = collectSourceTiming(tune, buffer, noteMap);
    }

    const seconds = findEventSeconds(this.sourceTiming, opts.startChar);
    const duration = this.buffer.getAudioBuffer()?.duration ?? 0;
    if (seconds >= duration) return;
    this.buffer.seek(seconds, "seconds");
    this.buffer.start();
    // abcjs can share its active audio context across multiple editors.
    const clock = api.synth?.activeAudioContext?.() ?? this.audioContext;
    this.trackPosition(clock, seconds, duration);
  }

  stop(): void {
    this.generation++;
    this.clearPosition();
    if (this.buffer) {
      try {
        this.buffer.stop();
      } catch {
        /* ignore */
      }
    }
  }

  private trackPosition(clock: AudioContext, offset: number, duration: number): void {
    const notes = this.sourceTiming.filter((event) => event.isNote);
    const startedAt = clock.currentTime;
    let next = 0;
    const update = () => {
      const position = offset + (clock.currentTime - startedAt);
      if (position >= duration) {
        this.stop();
        this.onEnded();
        return;
      }

      const firstPending = next;
      while (next < notes.length && notes[next].seconds <= position) next++;
      if (next > firstPending) {
        // A frame may span several notes. Show only the latest onset, along
        // with any other voice that reaches a note or rest at the same time.
        const onset = notes[next - 1].seconds;
        const startChars: number[] = [];
        for (let i = next - 1; i >= 0 && notes[i].seconds === onset; i--) {
          startChars.push(notes[i].startChar);
        }
        this.onPosition(startChars);
      }
      this.playbackFrame = requestAnimationFrame(update);
    };
    update();
  }

  private clearPosition(): void {
    if (this.playbackFrame !== null) cancelAnimationFrame(this.playbackFrame);
    this.playbackFrame = null;
    this.onPosition([]);
  }
}

interface SourceElement {
  el_type: string;
  startChar?: number;
  endChar?: number;
  currentTrackWholeNotes?: number | number[];
  currentTrackMilliseconds?: number | number[];
}

interface SourceTiming {
  startChar: number;
  endChar: number;
  seconds: number;
  isNote: boolean;
}

function missingMeterMeasureTime(tune: unknown, options: SynthOptions): number | undefined {
  const t = tune as {
    getMeterFraction: () => { den: number };
    metaText?: { tempo?: { bpm?: number; duration?: number[] } };
  };
  const denominator = t.getMeterFraction().den;
  if (Number.isFinite(denominator) && denominator > 0) return undefined;
  // For M:3 abcjs uses meterSize=1, but its default measure duration is NaN.
  // Give that whole-note measure a finite tempo, honoring an explicit Q: unit.
  const tempo = t.metaText?.tempo;
  const bpm = options.qpm ?? tempo?.bpm ?? options.defaultQpm ?? 180;
  const beat = options.qpm ? 1 / 4 : tempo?.duration?.reduce((sum, duration) => sum + duration, 0) ?? 1 / 4;
  return 60000 / bpm / (beat > 0 ? beat : 1 / 4);
}

function sourceVoices(tune: unknown): SourceElement[][] {
  const t = tune as { lines?: Array<{ staff?: Array<{ voices?: SourceElement[][] }> }> };
  const voices = new Map<string, SourceElement[]>();
  for (const line of t.lines ?? []) {
    (line.staff ?? []).forEach((staff, staffIndex) => {
      (staff.voices ?? []).forEach((voice, voiceIndex) => {
        const key = `${staffIndex}:${voiceIndex}`;
        const elements = voices.get(key) ?? [];
        elements.push(...voice);
        voices.set(key, elements);
      });
    });
  }
  return [...voices.values()];
}

/** Use the same whole-note units and multiplier as CreateSynth.prime(). */
function collectSourceTiming(
  tune: unknown,
  buffer: MidiBufferLike,
  tracks: NoteMapTrack[]
): SourceTiming[] {
  const multiplier = buffer.millisecondsPerMeasure / 1000 / buffer.meterSize;
  const sounding = new Map<number, number[]>();
  for (const track of tracks) {
    for (const note of track) {
      if (typeof note.startChar === "number") {
        const starts = sounding.get(note.startChar) ?? [];
        starts.push(note.start);
        sounding.set(note.startChar, starts);
      }
    }
  }
  const events: SourceTiming[] = [];
  for (const voice of sourceVoices(tune)) {
    let nextStart = buffer.flattened.totalDuration;
    for (let i = voice.length - 1; i >= 0; i--) {
      const { el_type, startChar, endChar, currentTrackWholeNotes: timing } = voice[i];
      if (el_type === "note" && timing !== undefined) {
        const starts = Array.isArray(timing) ? [...timing].sort((a, b) => a - b) : [timing];
        nextStart = starts[0];
        if (startChar === undefined || endChar === undefined) continue;

        const noteStarts = sounding.get(startChar);
        for (const [index, naturalStart] of starts.entries()) {
          const nextOccurrence = starts[index + 1] ?? Infinity;
          let soundStart = Infinity;
          for (const start of noteStarts ?? []) {
            if (start >= naturalStart && start < nextOccurrence) soundStart = Math.min(soundStart, start);
          }
          // Rests and tied continuations have no sound-map entry. The
          // flattener still annotates their location on each repeat pass.
          const start = Number.isFinite(soundStart) ? soundStart : naturalStart;
          events.push({ startChar, endChar, seconds: Math.max(0, start * multiplier), isNote: true });
        }
      } else if (el_type === "bar" && startChar !== undefined && endChar !== undefined) {
        events.push({ startChar, endChar, seconds: Math.max(0, nextStart * multiplier), isNote: false });
      }
    }
  }
  return events.sort((a, b) => a.seconds - b.seconds);
}

function findEventSeconds(events: SourceTiming[], startChar: number | undefined): number {
  if (typeof startChar !== "number") return 0;
  return events.find((ev) => ev.startChar <= startChar && ev.endChar > startChar)?.seconds ?? 0;
}
