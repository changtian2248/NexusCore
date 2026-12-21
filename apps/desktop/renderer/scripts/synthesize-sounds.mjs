#!/usr/bin/env node
// 离线合成。只在修改声音设计时运行，发行构建直接带上已核对的文件。
import { env, line, lowpass, noise, pluck, render, seconds, sine, sound } from "./_audio-synthesis.mjs";

const selected = process.argv[2];
if (!selected || selected === "plain") {
  // 两个单音靠音高区分。PCM 短片没有编码器延迟，也不需要备用编码。
  sound("plain", "notify", .088, -14, (t) => sine(740 * t) * env(t, .088, .006, .075));
  sound("plain", "error", .112, -14, (t) => sine(330 * t) * env(t, .112, .006, .093));
}

if (!selected || selected === "abyss") {
  const room = [[.18, .27], [.34, .16], [.52, .09]];
  const bell = pluck(293.66, 721);
  const mist = noise(732);
  const pad = lowpass(216);
  const breath = lowpass(1350);
  const shimmer = lowpass(220);
  const intro = render(6, t => {
    const swell = sine(line(t, 41, 59, 1));
    const phase = 73.42 * t + .04 * sine(t * 2.7);
    const saw = 2 * (phase % 1) - 1;
    const drone = pad(saw) * (.1 + .022 * sine(3.5 * t));
    const air = breath(mist());
    const whoosh = air - shimmer(air);
    const scale = [523.25, 659.25, 784].reduce((sum, f) => sum + sine(line(t - 2.5, f, 587.33, 1)), 0);
    const strike = t >= 4 ? .62 * bell() + .11 * sine(293.66 * (t - 4)) * Math.exp(-2.7 * (t - 4)) : 0;
    return .175 * swell * env(t, 2.4, 1, 1.4) + drone * env(t, 4.7, 1.4, 2.6)
      + .52 * whoosh * env(t - 1, .4, .12, .28)
      + .108 * scale * env(t - 2.5, 1.48, .57, .49)
      + strike * env(t - 4, 1.5, .003, .51);
  });
  sound("abyss", "intro", 6, -6, (_, i) => intro[i], room);
  sound("abyss", "boot", .9, -9, (t,i) =>
    (intro[seconds(3.6) + i] + .65 * intro[seconds(4) + i]) * env(t, .9, .035, .38),
    [[.18, .16], [.34, .09]]);
  sound("abyss", "click", .1, -14, t =>
    (sine(660*t) + .56*sine(666*t)) * env(t, .04, .002, .033),
    [[.015,.35], [.030,.19], [.045,.11], [.060,.047]]);
  sound("abyss", "hover", .022, -26, t => 2 / Math.PI * Math.asin(sine(1200*t)) * env(t, .022, .003, .018));
  sound("abyss", "notify", .26, -10, t => {
    const phase = t < .105 ? line(t,784,659,.105) : line(.105,784,659,.105) + line(t-.105,659,880,.07);
    return sine(phase) * (env(t,.11,.01,.085) + .85 * env(t-.1,.16,.019,.12));
  });
  sound("abyss", "success", .47, -9, t => [440,554.37,659.25].reduce((sum,f,i) => {
    const u = t - i * .09;
    return sum + sine(f * u) * env(u,.29,.009,.27) * Math.exp(-Math.max(0,u)*7);
  },0), [[.067,.18],[.136,.095]]);
  const rumble = lowpass(420);
  sound("abyss", "error", .22, -12, t => (sine(220*t) + .44*rumble(mist())
    + .45 * sine(233*t) * env(t,.115,.007,.08)) * env(t,.22,.004,.19));
  sound("abyss", "tab-switch", .065, -18, t => sine(500*t)*env(t,.025,.003,.021), [[.04,.24]]);
}

if (!selected || selected === "ember") {
  // 指数扫频用频率的积分求相位。低通后的锯齿叠在基音下，留出冲击声的空间。
  const grit = noise(4458);
  const sweep = lowpass(3450);
  const impact = lowpass(2000);
  const k = Math.log(1800 / 200) / 1.2;
  sound("ember", "boot", 1.2, -8, t => {
    const turns = 200 * Math.expm1(k * t) / k;
    const rising = sweep(2 * (turns % 1) - 1 + .32 * grit());
    return .73 * sine(80 * t) * env(t, .15, .004, .135)
      + (.21 * sine(turns) + .24 * rising) * env(t, 1.18, .34, .23)
      + .84 * impact(grit()) * env(t - 1.14, .06, .0015, .054);
  });
  const square = x => Math.tanh(4 * x);
  // WebKitGTK 的独立短音流偶尔在输出端尚未就绪时就 ended。
  // 保留原始包络，前后各留 30ms 无声保护，给设备建流及排空缓冲区的时间。
  function transient(id, duration, db, synth) {
    const tone = render(duration, synth);
    const pad = seconds(.03);
    sound("ember", id, duration + .06, db, (_, i) => tone[i-pad] ?? 0);
  }
  transient("click", .035, -12, t => {
    const tone = sine(740 * t);
    const mix = .83 * tone + .17 * square(tone);
    return (.46 * Math.round(mix * 32) / 32 + .54 * mix) * env(t, .035, .008, .020);
  });
  transient("hover", .018, -22, t => sine(1100 * t) * env(t, .018, .002, .015));
  sound("ember", "notify", .2, -10, t => sine(660 * t) * env(t, .09, .006, .068)
    + sine(880 * (t - .11)) * env(t - .11, .09, .006, .074));
  sound("ember", "success", .21, -9, t => [523, 659, 784].reduce((sum, f, i) => {
    const u = t - i * .07;
    return sum + sine(u * f) * env(u, i < 2 ? .08 : .07, .01, i < 2 ? .01 : .05);
  }, 0));
  sound("ember", "error", .26, -11, t => {
    const u = t < .13 ? t : t - .13;
    const tone = sine((t < .13 ? 415 : 392) * u);
    return (.84 * tone + .16 * square(tone)) * env(u, .13, .006, t < .13 ? .045 : .115);
  });
  const hiss = lowpass(1600);
  transient("tab-switch", .025, -16, t => (sine(line(t, 900, 500, .025))
    + .28 * hiss(grit())) * env(t, .025, .002, .021));
}
