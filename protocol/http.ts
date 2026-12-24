import type { FastifyInstance } from "fastify";
import type { Gateway, Confirmation, Refusal, Reservation, UInt } from "./v1.ts";

// 仅处理路由与错误传递。C 仍须逐字段校验来自网络的实际数据。
export const codes = {
  INVALID:400, BAD_TICKET:422, NO_BUDGET:409, BUSY:409, CONFLICT:409,
  NOT_OPEN:409, NOT_FOUND:404, CHAIN_UNAVAILABLE:503, RETRY:503
};
export type Code = keyof typeof codes;
export class GatewayError extends Error {
  readonly code:Code;
  constructor(code:Code, detail:string = code) { super(detail); this.code = code; }
}
type Id = {id:string};
type User = {user:string};
export function mountGateway(server:FastifyInstance, api:Gateway) {
  server.setErrorHandler((error, _request, reply)=>{
    if (error instanceof GatewayError)
      return reply.code(codes[error.code]).send({code:error.code,message:error.message});
    if (error instanceof Error && "statusCode" in error && error.statusCode === 400)
      return reply.code(400).send({code:"INVALID",message:"invalid request"});
    return reply.code(500).send({code:"INTERNAL",message:"gateway error"});
  });
  server.post<{Body:Reservation}>("/reservations", r=>api.reserve(r.body));
  server.post<{Params:Id;Body:Confirmation}>("/reservations/:id/confirm", r=>api.confirm(r.params.id,r.body));
  server.post<{Params:Id;Body:Refusal}>("/reservations/:id/refuse", r=>api.refuse(r.params.id,r.body));
  server.get<{Params:Id}>("/reservations/:id", r=>api.lookup(r.params.id));
  server.get<{Params:User}>("/accounts/:user", r=>api.account(r.params.user));
  server.post<{Params:User;Body:{epoch:UInt}}>("/accounts/:user/prepare-close", r=>{
    if (!r.body || typeof r.body.epoch!=="string") throw new GatewayError("INVALID");
    return api.prepareClose(r.params.user,r.body.epoch);
  });
}
export function httpGateway(base:string):Gateway {
  const esc = encodeURIComponent;
  async function send<T>(route:string, body?:unknown):Promise<T> {
    const response = await fetch(base + route,{
      signal:AbortSignal.timeout(8000),
      ...(body===undefined ? {} : {
        method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)
      })
    });
    const value = await response.json() as {code?:string;message?:string};
    if (!response.ok) {
      if (value.code && Object.hasOwn(codes,value.code))
        throw new GatewayError(value.code as Code,value.message);
      throw new Error("Gateway HTTP " + response.status);
    }
    return value as T;
  }
  return {
    reserve:input=>send("/reservations",input),
    confirm:(id,input)=>send("/reservations/"+esc(id)+"/confirm",input),
    refuse:(id,input)=>send("/reservations/"+esc(id)+"/refuse",input),
    lookup:id=>send("/reservations/"+esc(id)),
    account:user=>send("/accounts/"+esc(user)),
    prepareClose:(user,epoch)=>send("/accounts/"+esc(user)+"/prepare-close",{epoch})
  };
}
