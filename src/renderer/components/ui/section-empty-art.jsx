import { VendiaBolt } from "../TicketPrinter";

export function SectionEmptyArt({ type }) {
  return (
    <div className="vt-stage vt-empty section-empty-art" aria-hidden="true">
      <VendiaBolt className="vt-empty-bolt" />
      <svg viewBox="0 0 146 106" fill="none" className="relative h-full w-full">
        {type === "movements" && <>
          <g className="section-art-float" stroke="#7191bd" strokeWidth="2" strokeLinejoin="round">
            <path d="m22 38 24-11 24 11v32L46 82 22 70Z" fill="#f8fafc" />
            <path d="m22 38 24 12 24-12M46 50v32M34 32l24 12" />
          </g>
          <g className="section-art-slide" stroke="#bcd1eb" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
            <path d="M82 35h35l-7-7m7 7-7 7M117 61H82l7-7m-7 7 7 7" />
          </g>
        </>}
        {type === "suppliers" && <>
          <g className="section-art-drive" stroke="#7191bd" strokeWidth="2" strokeLinejoin="round">
            <path d="M20 32h62v39H20Z" fill="#f8fafc" />
            <path d="M82 45h20l15 15v11H82Z" fill="#d9e7f6" />
            <path d="M89 49h11l10 11H89Z" fill="#92acd0" />
            <circle cx="40" cy="73" r="8" fill="#d9e7f6" />
            <circle cx="100" cy="73" r="8" fill="#d9e7f6" />
            <path d="m38 43 13-6 13 6v15l-13 6-13-6Zm0 0 13 7 13-7m-13 7v14" />
          </g>
        </>}
        {type === "transactions" && <>
          <g className="section-art-receipt">
            <path d="M34 13h57v78l-7-4-7 4-7-4-7 4-7-4-7 4-7-4-7 4Z" fill="#f8fafc" />
            <path d="M44 27h37M44 36h25M44 49h37M44 58h37M44 70h21" stroke="#91a9c9" strokeWidth="2" strokeLinecap="round" strokeDasharray="4 3" />
          </g>
          <g className="section-art-coin">
            <circle cx="106" cy="72" r="17" fill="#d9e7f6" stroke="#668bbd" strokeWidth="2" />
            <path d="m98 72 5 5 10-11" stroke="#416a9f" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          </g>
        </>}
        {type === "promotions" && <>
          <g className="section-art-float" stroke="#7191bd" strokeWidth="2" strokeLinejoin="round">
            <path d="m23 44 43-25 34 6 9 29-49 30-37-20Z" fill="#f8fafc" />
            <circle cx="91" cy="37" r="4" fill="#91a9c9" />
            <path d="m48 65 18-24" strokeWidth="3" strokeLinecap="round" />
            <circle cx="48" cy="46" r="4" /><circle cx="67" cy="64" r="4" />
          </g>
          <g className="section-art-coin">
            <circle cx="108" cy="76" r="15" fill="#d9e7f6" stroke="#668bbd" strokeWidth="2" />
            <path d="m101 76 5 5 9-10" stroke="#416a9f" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          </g>
        </>}
        {type === "credit" && <>
          <g className="section-art-receipt" stroke="#7191bd" strokeWidth="2" strokeLinejoin="round">
            <path d="M30 19h55a5 5 0 0 1 5 5v59H35a5 5 0 0 1-5-5Z" fill="#f8fafc" />
            <path d="M39 19v64M47 33h32M47 44h26M47 55h32M47 66h20" strokeLinecap="round" />
            <path d="M25 29h9M25 40h9M25 51h9M25 62h9M25 73h9" strokeLinecap="round" />
          </g>
          <g className="section-art-coin">
            <circle cx="105" cy="72" r="17" fill="#d9e7f6" stroke="#668bbd" strokeWidth="2" />
            <path d="M98 72h14m-7-7v14" stroke="#416a9f" strokeWidth="3" strokeLinecap="round" />
          </g>
        </>}
        {type === "products" && <>
          <g className="section-art-float" stroke="#7191bd" strokeWidth="2" strokeLinejoin="round">
            <path d="m23 40 29-15 29 15v32L52 87 23 72Z" fill="#f8fafc" />
            <path d="m23 40 29 15 29-15M52 55v32M37 33l29 15" />
          </g>
          <g className="section-art-slide" stroke="#7191bd" strokeWidth="2" strokeLinejoin="round">
            <path d="m78 27 17-9 17 9v19l-17 9-17-9Z" fill="#d9e7f6" />
            <path d="m78 27 17 9 17-9M95 36v19" />
          </g>
        </>}
        {type === "categories" && <>
          <g className="section-art-slide" stroke="#7191bd" strokeWidth="2" strokeLinejoin="round">
            <path d="m44 24 43-6 19 16-9 25-48 6-14-19Z" fill="#d9e7f6" />
            <circle cx="91" cy="34" r="4" />
          </g>
          <g className="section-art-float" stroke="#7191bd" strokeWidth="2" strokeLinejoin="round">
            <path d="m24 49 43-13 22 13-4 27-48 15-17-18Z" fill="#f8fafc" />
            <circle cx="74" cy="51" r="4" />
            <path d="m32 63 24-7m-20 16 25-8" strokeLinecap="round" />
          </g>
        </>}
      </svg>
    </div>
  );
}
