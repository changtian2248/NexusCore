import mark from "../../../../src-tauri/icons/nexus-n.png";

/** 定版帧的透明母版。静态题头保留片中的定位线，移动的光段由后方画布绘制。 */
export function SignalMark() {
  return <svg className="ember-mark" viewBox="0 0 560 148" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="em-rail">
        <stop stopColor="#ff792a" stopOpacity="0"/>
        <stop offset=".49" stopColor="#ff6723" stopOpacity=".62"/>
        <stop offset=".72" stopColor="#ffcf87"/>
        <stop offset="1" stopColor="#ff9d59" stopOpacity="0"/>
      </linearGradient>
      <radialGradient id="em-light">
        <stop stopColor="#ff4e12" stopOpacity=".44"/>
        <stop offset=".46" stopColor="#f15b14" stopOpacity=".2"/>
        <stop offset="1" stopColor="#e65c1d" stopOpacity="0"/>
      </radialGradient>
    </defs>
    <ellipse cx="372" cy="68" rx="181" ry="74" fill="url(#em-light)"/>
    <g stroke="url(#em-rail)">
      {Array.from({length:11},(_,i) =>
        <path key={i} opacity={i===5 ? .88 : .31} strokeWidth={i===5 ? 1.1 : .63}
          d={`M0 ${25+i*9} C145 ${174-i*17} 194 ${11+i*9} 341 ${59+i*1.3} M402 ${68-i*1.2} C452 ${64-i*1.4} 478 ${16+i*9} 576 ${18+i*10}`}/>)}
      <path d="M18 104H200L238 66H556M136 132H256L292 96H488L517 67H560" opacity=".53" strokeWidth=".9"/>
      <path d="M102 20h430M140 112h402" strokeDasharray="1 7" opacity=".6"/>
    </g>
    <g stroke="#ffb881" strokeWidth=".85">
      <path opacity=".7" d="M332 32h-12v12m0 42v12h12m80 0h12V86m0-42V32h-12"/>
      <path opacity=".25" d="M320 8v108m104 0V8M298 32h150M298 98h150"/>
      <path opacity=".8" d="M372 17v7m0 84v7M171 62v8m-4-4h8m307 26v8m-4-4h8"/>
      <path opacity=".48" d="M246 35h29m-29 4h14m226 35h30m-13 4h13"/>
    </g>
    {[[197,92],[245,66],[278,50],[292,96],[316,64],[431,63],[459,67],[469,96],[506,33]].map(([x,y],i) =>
      <g key={i}><circle cx={x} cy={y} r={i%3 ? 3 : 5} fill="#ff8a2e" opacity=".16"/>
        <rect x={x!-1} y={y!-1} width="2" height="2" fill="#ffd297" opacity=".91"/></g>)}
    <image href={mark} x="334" y="27" width="76" height="76" />
  </svg>;
}
