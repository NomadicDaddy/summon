// Turns screencast frames into a constant 24 fps mp4 (plan r9 section 4). The screencast sends a
// frame only when the page repaints, so each frame is held until the next one and the last until
// the script's duration. ffmpeg only resamples to 24 fps: it never scales, pads or crops.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const FPS = 24;

export interface TimedFrame {
	file: string;
	/** Seconds from the start of the recording. */
	at: number;
}
export interface Probe {
	width: number;
	height: number;
	rFrameRate: string;
	frames: number;
	duration: number;
}

/**
 * The ffconcat list. The first frame starts at 0 whenever it arrived, every frame lasts until the
 * next, and the last lasts until `duration`, so the list always totals exactly `duration`.
 */
export function concatList(frames: readonly TimedFrame[], duration: number): string {
	if (!frames.length) throw new Error('No frames were recorded.');
	const kept = frames.filter((frame) => frame.at < duration);
	const lines = kept.map((frame, index) => {
		const start = index === 0 ? 0 : Math.max(0, frame.at);
		const end = kept[index + 1]?.at ?? duration;
		return `file '${frame.file}'\nduration ${Math.max(0, end - start).toFixed(6)}`;
	});
	// The concat demuxer applies a duration only to a file that has a successor.
	const last = kept.at(-1);
	if (last) lines.push(`file '${last.file}'`);
	return `ffconcat version 1.0\n${lines.join('\n')}\n`;
}

function tool(name: string): string {
	const path = Bun.which(name);
	if (!path) throw new Error(`${name} must be on PATH (a documented prerequisite; not bundled).`);
	return path;
}

export function preflightTools(): void {
	tool('ffmpeg');
	tool('ffprobe');
}

/** Encode frames.ffconcat in `folder` to `name`, then probe the file itself. */
export async function encode(folder: string, name: string, duration: number): Promise<Probe> {
	const ffmpeg = Bun.spawnSync({
		cmd: [
			tool('ffmpeg'),
			'-y',
			'-f',
			'concat',
			'-safe',
			'0',
			'-i',
			'frames.ffconcat',
			'-vf',
			`fps=${String(FPS)}`,
			'-t',
			duration.toFixed(6),
			'-c:v',
			'libx264',
			'-pix_fmt',
			'yuv420p',
			name,
		],
		cwd: folder,
		stderr: 'pipe',
	});
	await writeFile(join(folder, 'ffmpeg.log'), ffmpeg.stderr);
	if (ffmpeg.exitCode !== 0) throw new Error(`ffmpeg failed (exit ${String(ffmpeg.exitCode)}).`);
	const ffprobe = Bun.spawnSync({
		cmd: [
			tool('ffprobe'),
			'-v',
			'error',
			'-select_streams',
			'v:0',
			'-count_frames',
			'-show_entries',
			'stream=width,height,r_frame_rate,nb_read_frames:format=duration',
			'-of',
			'json',
			name,
		],
		cwd: folder,
	});
	await writeFile(join(folder, 'ffprobe.json'), ffprobe.stdout);
	if (ffprobe.exitCode !== 0) throw new Error('ffprobe failed.');
	const report = JSON.parse(ffprobe.stdout.toString()) as {
		streams: { width: number; height: number; r_frame_rate: string; nb_read_frames: string }[];
		format: { duration: string };
	};
	const stream = report.streams[0];
	if (!stream) throw new Error('ffprobe found no video stream.');
	return {
		width: stream.width,
		height: stream.height,
		rFrameRate: stream.r_frame_rate,
		frames: Number(stream.nb_read_frames),
		duration: Number(report.format.duration),
	};
}

/** Spec 2's bar, measured from the file: 1920x1080, 24/1, duration within a frame of the script. */
export function probeProblems(probe: Probe, duration: number): string[] {
	const problems: string[] = [];
	if (probe.width !== 1920 || probe.height !== 1080)
		problems.push(`size ${String(probe.width)}x${String(probe.height)}, not 1920x1080`);
	if (probe.rFrameRate !== '24/1') problems.push(`frame rate ${probe.rFrameRate}, not 24/1`);
	if (Math.abs(probe.duration - duration) > 1 / FPS)
		problems.push(`duration ${String(probe.duration)} s, not ${String(duration)} s ±1/24`);
	if (Math.abs(probe.frames - duration * FPS) > 1)
		problems.push(`${String(probe.frames)} frames, not ${String(duration * FPS)} ±1`);
	return problems;
}
