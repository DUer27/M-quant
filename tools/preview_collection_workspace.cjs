// Static UI preview on a separate port. Data APIs are read-only proxies to the running service.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../platform/quant-factor-platform'),port=Number(process.env.M_QUANT_PREVIEW_PORT||5557);
const upstream=new URL(process.env.M_QUANT_API_URL||'http://127.0.0.1:5555');
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml'};
http.createServer((req,res)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;
  if(!['GET','HEAD'].includes(req.method)&&pathname!=='/auth/login'){
    res.writeHead(409,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify({error:'独立预览仅供读取；保存、采集及交易操作不会提交到运行服务。'}));return;
  }
  if(pathname==='/'||pathname==='/index.html'||pathname==='/market-center/'||pathname.startsWith('/assets/')||/^\/market-center\/market-center\.(?:js|css)$/.test(pathname)){
    let relative=pathname==='/'||pathname==='/index.html'?'index.html':pathname==='/market-center/'?'market-center/index.html':decodeURIComponent(pathname.slice(1));
    const file=path.resolve(root,relative);
    if(!file.startsWith(root+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end('Not found');return;}
    res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':'no-store'});fs.createReadStream(file).pipe(res);return;
  }
  const proxy=http.request({hostname:upstream.hostname,port:upstream.port,path:req.url,method:req.method,headers:{...req.headers,host:upstream.host}},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
  proxy.on('error',()=>{res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'运行服务暂不可读'}));});req.pipe(proxy);
}).listen(port,'127.0.0.1',()=>console.log(JSON.stringify({preview:'http://127.0.0.1:'+port,upstream:upstream.origin,readOnly:true})));
