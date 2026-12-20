import {seed,tok,bigTok} from "./lib.mjs";
const t=(m)=>new Date(Date.UTC(2026,10,1,10,m)).toISOString();
export const BIG={installId:"legacy-big",token:bigTok(513),platform:"p".repeat(33),deviceName:"Oversized legacy "+"d".repeat(240),hostName:"h".repeat(257)};
const which=process.argv[2];
if(which==="legacy") seed([
 {token:tok("legacy-noid"),platform:"ios",deviceName:"Legacy NoID iPhone",createdAt:t(1),lastSeenAt:t(1),muted:true},
 {...BIG,createdAt:t(2),lastSeenAt:t(2)},
 {installId:"syn-pixel",token:tok("pixel-1"),platform:"android",deviceName:"Synthetic Pixel",hostName:"synthetic-host",createdAt:t(3),lastSeenAt:t(3)},
 {installId:"syn-ipad",platform:"ios",deviceName:"Synthetic iPad (no token)",createdAt:t(4),lastSeenAt:t(4)},
 {installId:"syn-mac",platform:"darwin",deviceName:"Synthetic MacBook",createdAt:t(5),lastSeenAt:t(5)},
],{removed:["gone-1"]});
const many=(n)=>Array.from({length:n},(_,i)=>({installId:`cap-${String(i).padStart(2,"0")}`,token:tok(`cap-${i}`),platform:i%2?"android":"ios",deviceName:`Capacity phone ${String(i).padStart(2,"0")}`,hostName:"synthetic-host",createdAt:t(i%60),lastSeenAt:t(i%60)}));
if(which==="near") seed(many(62));
if(which==="over") seed([...many(65),{...BIG,createdAt:t(2),lastSeenAt:t(2)}]);
