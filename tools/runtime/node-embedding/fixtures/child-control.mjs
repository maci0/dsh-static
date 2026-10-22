if (!process.send) throw new Error('missing native IPC channel')
process.send({kind:'actual child entry',url:import.meta.url,pid:process.pid},()=>process.disconnect())
