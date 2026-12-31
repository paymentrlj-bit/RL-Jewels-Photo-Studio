import {describe,it,expect} from 'vitest';
import {prompt} from '../../src/studioTools';
const o={size:'M',finger:'Ring',hand:'Left',model:'Female',scene:'Ivory silk',quality:'High',ratio:'Square'};
describe('creative tools (offline)',()=>{
 it('keeps edits inside a mask',()=>expect(prompt('Retouch','Precision',{...o,note:'Remove putty'},1,true)).toContain('Edit white areas only'));
 it('uses the chosen hand',()=>expect(prompt('Try-On','Ring',o,0,false)).toContain('Left hand, Ring finger'));
 it('supports sets',()=>expect(prompt('Try-On','Set',o,2,false)).toContain('all 3'));
 it('rejects invalid styles',()=>expect(()=>prompt('Creative','unknown',o,0,false)).toThrow());
 it('keeps video local',()=>expect(()=>prompt('Video','Vertical reel',o,0,false)).toThrow());
});

it('applies ring placement only when selected in Fashion',()=>{
 const text=prompt('Fashion','Editorial',{...o,hand:'Right',ringFit:'on'},0,false);
 expect(text).toContain('Right hand, Ring finger');
 expect(text).toContain('Never substitute bare prongs');
 expect(prompt('Fashion','Bridal',o,0,false)).not.toContain('Ring finger');
});
