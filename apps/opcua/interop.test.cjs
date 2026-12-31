// Run with node-opcua 2.198.5 installed in a separate QA directory.
// Set NODE_PATH to that directory's node_modules. The test binds loopback only.
const {spawn}=require('node:child_process');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {createInterface}=require('node:readline');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const test=require('node:test');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'scada-ua-check-'));
const opc=require("node-opcua");
async function mock(port,dir) {
const manager=new opc.OPCUACertificateManager({rootFolder:path.join(dir,"server-pki"),automaticallyAcceptUnknownCertificate:true});
const server=new opc.OPCUAServer({hostname:"localhost",host:"127.0.0.1",port,resourcePath:"/UA/Test",serverCertificateManager:manager,allowAnonymous:true,userManager:{isValidUser:(user,pwd)=>user==="qa"&&pwd==="qa-test"},nodeset_filename:[opc.nodesets.standard]});
await server.initialize();
const ns=server.engine.addressSpace.getOwnNamespace();
const folder=ns.addObject({organizedBy:server.engine.addressSpace.rootFolder.objects,browseName:'Line',nodeId:'s=Line'});
let value=25;
ns.addVariable({componentOf:folder,nodeId:'s=Temp',browseName:"Temperature",dataType:"Double",minimumSamplingInterval:50,value:{get:()=>new opc.Variant({dataType:opc.DataType.Double,value}),set:v=>{value=v.value;return opc.StatusCodes.Good;}}});
const run=ns.addVariable({componentOf:folder,nodeId:'s=Run',browseName:'Running',dataType:'Boolean',accessLevel:'CurrentRead',minimumSamplingInterval:50,value:new opc.Variant({dataType:opc.DataType.Boolean,value:true})});
let counter=[0,1];
ns.addVariable({componentOf:folder,nodeId:'s=Counter',browseName:'Counter',dataType:'UInt64',minimumSamplingInterval:50,
  value:{get:()=>new opc.Variant({dataType:opc.DataType.UInt64,arrayType:opc.VariantArrayType.Scalar,value:counter}),set:v=>{counter=v.value;return opc.StatusCodes.Good;}}});
await server.start();
return {server,run,value:()=>value};
}
const executable=path.resolve(__dirname,'../../target/ua/scada-opcua.exe');

test('OPC UA secure session and anonymous subscription', {timeout:90000}, async t=>{
  const port=38000+Math.floor(Math.random()*1600);
  const {server,value}=await mock(port,dir);
  t.after(async()=>server.shutdown(0));
  const config={endpoint:'opc.tcp://localhost:'+port+'/UA/Test',securityMode:'SignAndEncrypt',
    securityPolicy:'Basic256Sha256',identity:'UserName',username:'qa',pollMs:100};
  function start(op,body={}) {
    const worker=spawn(executable,[],{windowsHide:true,stdio:['pipe','pipe','inherit']});
    const lines=createInterface({input:worker.stdout})[Symbol.asyncIterator]();
    const send=data=>worker.stdin.write(JSON.stringify(data)+'\n');
    const next=async()=>{
      const line=await lines.next();
      assert(!line.done,'unexpected client exit');
      const event=JSON.parse(line.value);
      if(event.type==='error')throw Error(event.message);
      return event;
    };
    send({op,root:dir,deviceId:'ua_test',config,...body});
    return {worker,send,next};
  }
  async function call(op,body){
    const {worker,next}=start(op,body);
    worker.stdin.end();
    try { return (await next()).data; } finally { worker.kill(); }
  }
  const {endpoints}=await call('discover');
  const endpoint=endpoints.find(e=>e.securityMode===config.securityMode && e.securityPolicy===config.securityPolicy);
  const {fingerprint}=endpoint.certificate;
  await assert.rejects(call('test'),/未信任/);
  await assert.rejects(call('trust',{fingerprint:'0'.repeat(64)}),/指纹/);
  await call('trust',{fingerprint});
  await call('credentials',{password:'qa-test'});
  const nodes=await call('browse',{nodeId:'ns=1;s=Line'});
  assert.equal(nodes.find(n=>n.name==='Temperature').dataType,'float64');
  assert.equal(nodes.find(n=>n.name==='Running').writable,false);
  await call('revoke',{fingerprint});
  assert(!(await call('certificates')).saved);

  Object.assign(config,{securityMode:'None',securityPolicy:'None',identity:'Anonymous'});
  const {worker,send,next}=start('subscribe',{tags:[
    {id:'temp',address:'ns=1;s=Temp',dataType:'float64',writable:true},
    {id:'state',address:'ns=1;s=Run',dataType:'bool',writable:true},
    {id:'counter',address:'ns=1;s=Counter',dataType:'uint64',writable:true,feedbackId:'counter'},
    {id:'invalid',address:'ns=1;s=Unknown',dataType:'bool',writable:false},
  ]});
  t.after(()=>worker.kill());
  let failed=false,ready=false;
  while(!ready) {
    const event=await next();
    if(event.id==='invalid')failed=event.quality==='bad';
    if(event.type==='ready') {assert.equal(event.count,3);ready=true;}
  }
  assert(failed);
  const ack=async command=>{
    send(command);
    while(true){const event=await next();if(event.type==='ack')return event.ok;}
  };
  assert(!await ack({id:'state',value:false}));
  assert(await ack({id:'temp',value:28.5}));
  assert.equal(value(),28.5);
  const max='18446744073709551615';
  assert(await ack({id:'counter',value:max}));
  for(;;){
    const sample=await next();
    if(sample.type==='sample'&&sample.id==='counter'&&sample.value===max){
      assert.equal(sample.quality,'good');
      assert(Date.parse(sample.sourceTs)>0);
      break;
    }
  }
  const closed=once(worker,'exit');
  worker.stdin.end();
  assert.equal((await closed)[0],0);
});

