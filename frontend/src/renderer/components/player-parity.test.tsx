import {fireEvent, render} from "@testing-library/react";
import {it,vi} from "vitest";
import {writeFileSync} from "node:fs";
import {VideoPlayer} from "./VideoPlayer";
import {ArtifactVideoPlayer} from "./artifact-comments/ArtifactCommentsMedia";
it("compares players",()=>{
Object.defineProperty(document,"fullscreenEnabled",{configurable:true,value:true});
vi.spyOn(HTMLMediaElement.prototype,"pause").mockImplementation(()=>{});
const output=[];
for(const node of [<VideoPlayer src="/test.webm" label="demo"/>,<ArtifactVideoPlayer src="/test.webm" title="demo"/>]){
const {container,unmount}=render(node);
const video=container.querySelector("video")!;
Object.defineProperty(video,"duration",{value:20});
fireEvent.durationChange(video);
for(const event of ["loadedmetadata","play","waiting","pause","volumechange"]){
fireEvent(video,new Event(event));
output.push(container.innerHTML.replace(/radix-[^"]*/g,"radix").replace(/_r_[\w]+_/g,"id"))
}
unmount();
}
writeFileSync("/tmp/desktop-"+process.env.SNAPSHOT_SIDE,JSON.stringify(output))
})
