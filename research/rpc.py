import json,subprocess
RPC="https://rpc.mainnet.chain.robinhood.com"
def rpc(m,p):
    body=json.dumps({"jsonrpc":"2.0","id":1,"method":m,"params":p})
    out=subprocess.run(["curl","-s","--max-time","60","-X","POST",RPC,"-H","content-type: application/json","-H","user-agent: Mozilla/5.0","-d",body],capture_output=True,text=True).stdout
    try: return json.loads(out).get('result')
    except Exception: return None
