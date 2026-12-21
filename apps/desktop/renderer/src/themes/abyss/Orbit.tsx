/** 工作台题头的静态插画。星云与星点在沙箱里独立漂移。 */
export function Orbit() {
  return <svg className="abyss-orbit" viewBox="0 0 520 174" fill="none" aria-hidden="true">
    <defs>
      <radialGradient id="or-haze">
        <stop stopColor="#929bff" stopOpacity=".45" />
        <stop offset=".45" stopColor="#645df0" stopOpacity=".2" />
        <stop offset="1" stopColor="#4b42cf" stopOpacity="0" />
      </radialGradient>
      <radialGradient id="or-planet" cx=".73" cy=".77" r=".83">
        <stop stopColor="#0d1231" /><stop offset=".56" stopColor="#171a47" />
        <stop offset=".79" stopColor="#373386" /><stop offset=".91" stopColor="#7463c0" />
        <stop offset=".978" stopColor="#a6acff" /><stop offset="1" stopColor="#f1eaff" />
      </radialGradient>
      <linearGradient id="or-belt" x2="1" y2=".25">
        <stop stopColor="#7694ff" stopOpacity=".12" /><stop offset=".46" stopColor="#a4b5ff" />
        <stop offset=".76" stopColor="#c59efa" stopOpacity=".7" /><stop offset="1" stopColor="#d4c5ff" stopOpacity=".15" />
      </linearGradient>
      <clipPath id="or-surface"><circle cx="345" cy="80" r="57" /></clipPath>
    </defs>
    <ellipse cx="317" cy="80" rx="210" ry="96" fill="url(#or-haze)" />
    <g transform="rotate(-17 345 80)">
      <g stroke="url(#or-belt)">
        <ellipse cx="345" cy="80" rx="230" ry="37" opacity=".23" />
        <ellipse cx="345" cy="80" rx="214" ry="34" opacity=".5" strokeDasharray="1 6" />
        <ellipse cx="345" cy="80" rx="161" ry="26" opacity=".3" />
        <ellipse cx="345" cy="80" rx="124" ry="20" opacity=".42" />
        <ellipse cx="345" cy="80" rx="101" ry="15" opacity=".32" strokeWidth="4" />
      </g>
      <circle cx="345" cy="80" r="57" fill="url(#or-planet)" />
      <g clipPath="url(#or-surface)" stroke="#aaacff" opacity=".07">
        {[0,1,2,3,4,5,6,7,8,9,10].map(i => <path key={i}
          d={`M275 ${8+i*10} q58 26 136 -1`} strokeWidth={i%4===0?4:1.2}/>)}
      </g>
      <g stroke="url(#or-belt)">
        <path d="M221 80 a124 20 0 0 0 248 0" opacity=".75" />
        <path d="M244 80 a101 15 0 0 0 202 0" strokeWidth="4" opacity=".42" />
        <path d="M239 80 a106 16.5 0 0 0 212 0" opacity=".72" />
        <path d="M261 80 a84 13 0 0 0 168 0" strokeWidth="1.5" opacity=".36" />
        <path d="M184 80 a161 26 0 0 0 322 0" opacity=".4" />
      </g>
      <circle cx="207" cy="67" r="6.5" fill="url(#or-planet)" />
      <circle cx="432" cy="111" r="2.4" fill="#b8c4ff" />
    </g>
    <path d="M226 52l1 7 7 1-7 1-1 7-1-7-7-1 7-1zM469 110l.7 4 4 .7-4 .7-.7 4-.7-4-4-.7 4-.7z" fill="#d5d9ff" />
  </svg>;
}
