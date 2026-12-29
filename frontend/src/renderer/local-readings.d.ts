type WebsiteReading={state:"ok"|"expired"|"setup"|"unavailable"|"historical"|"redirect";source?:string;at?:string;rows?:{label:string;used:number;detail?:string}[]};
type MeterRow={label:string;used:number;left:number|null;unit:"USD"|"requests"|"units"|"%";durationMinutes?:number;plan?:string;reset?:string};
type MeterResult={rows:MeterRow[]|null;at:string;};
interface Window {
 aoLocalReadings?:{
  website?:(id:string)=>Promise<WebsiteReading>;
  router:()=>Promise<MeterResult>;
  muse:()=>Promise<MeterResult>;
  copilot:()=>Promise<MeterResult>;
  release:()=>Promise<{rows:string|null;at:string}>;
 };
}
