/** Assert the six Blender readiness cases through independent Unreal readback. */
import assert from "node:assert/strict";
import { join } from "node:path";

type Sample = {
  bones: Record<string, { position: number[]; rotation: number[]; scale: number[] }>;
  curves: Record<string, number>;
};
function close(actual: number, expected: number, tolerance = 0.001) {
  assert.ok(Math.abs(actual - expected) < tolerance, "Expected " + expected + " got " + actual);
}
function angle(samples: Sample[], bone: string) {
  const a = samples[0].bones[bone].rotation,
    b = samples[2].bones[bone].rotation;
  return (360 * Math.acos(Math.min(1, Math.abs(a.reduce((acc, x, i) => acc + x * b[i], 0))))) / Math.PI;
}
let baseline: string[] | undefined;
const changed = Bun.argv[2] === "--changed-after-two";
function checkImages(dir: string, name: string, mesh: string, animated: boolean) {
  const frames: Buffer[] = [];
  for (let i = 0; i < (animated ? 3 : 1); i++) {
    const file = join(dir, name + "_" + mesh + "_" + i + ".png");
    const image = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      "scale=128:128",
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ]);
    assert.equal(image.exitCode, 0, image.stderr.toString());
    const rgb = image.stdout;
    assert.equal(rgb.length, 128 * 128 * 3);
    assert.ok(Math.max(...rgb) - Math.min(...rgb) > 16, "Flat image: " + file);
    if (name === "texture" || name === "coffer") {
      let warm = 0;
      for (let j = 0; j < rgb.length; j += 3) if (rgb[j] > rgb[j + 2] + 12) warm++;
      assert.ok(warm > 100, "Expected painted or wood surfaces: " + file);
    }
    for (const prior of frames) {
      let differences = 0;
      for (let j = 0; j < rgb.length; j++) if (Math.abs(rgb[j] - prior[j]) > 12) differences++;
      assert.ok(differences > 100, "Pose did not visibly change: " + file);
    }
    frames.push(rgb);
  }
}
for (const [index, dir] of Bun.argv.slice(changed ? 3 : 2).entries()) {
  const job = await Bun.file(join(dir, "job.json")).json();
  const complete = await Bun.file(join(dir, "complete.json")).json();
  const reports = await Bun.file(join(dir, "assets.json")).json();
  const paths: string[] = [];
  for (const [name, report] of Object.entries<any>(reports)) {
    paths.push(...Object.keys(report.assets));
    assert.equal(Object.keys(report.meshes).length, 1, name);
    if (job.render)
      checkImages(dir, name, Object.keys(report.meshes)[0], Object.keys(report.clips).length > 0);
    const mesh: any = Object.values(report.meshes)[0];
    if (name === "texture") {
      mesh.size.forEach((x: number) => close(x, 200));
      close(mesh.sockets.SOCKET_Handle[2], 100);
      assert.equal(report.materials.M_Paint["Base Color"], "T_Paint_Base_Color");
    } else if (name === "variants") {
      assert.equal(mesh.hulls, 1);
      assert.deepEqual(mesh.triangles, [320, 160, 80]);
    } else {
      const clip = report.clips[name + "_Anim"];
      close(clip.seconds, 1);
      assert.equal(clip.intervals, name === "coffer" ? 24 : 30);
      const samples: Sample[] = clip.samples;
      for (const sample of samples)
        for (const bone of Object.values(sample.bones)) bone.scale.forEach((v) => close(v, 1));
      if (name === "Animated") {
        const travel = changed && index >= 2 ? 225 : 300;
        samples.forEach((s, i) => close(s.bones.Animated.position[0], (travel * i) / 2));
      } else if (name === "Morph") {
        assert.deepEqual(mesh.morphs, ["Stretch"]);
        samples.forEach((s, i) => close(s.curves.Stretch ?? s.curves.stretch, 0.5 * i));
      } else if (name === "bend") {
        close(mesh.size[2], 100);
        close(angle(samples, "tip"), (1.3 * 180) / Math.PI);
        close(samples[2].bones.tip.position[2], 50);
      } else if (name === "coffer") {
        close(mesh.size[0], 90);
        close(angle(samples, "lid"), 70);
        close(angle(samples, "base"), 0);
        close(report.materials.M_Brass.Metallic, 0.76);
        close(report.materials.M_Oak.Roughness, 0.45);
        close(samples[2].bones.lid.position[1], -25);
      } else throw Error("Unexpected fixture " + name);
    }
  }
  assert.equal(complete.count, 6);
  assert.equal(paths.length, 20);
  paths.sort();
  if (baseline) assert.deepEqual(paths, baseline);
  baseline = paths;
  console.log(complete.mode + " passed: six packages, twenty stable asset paths");
}
assert.ok(baseline, "Pass one or more job directories");
