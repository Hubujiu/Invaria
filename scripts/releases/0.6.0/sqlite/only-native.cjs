// Optional trusted native replay only. NODE_OPTIONS loads this assertion in
// the controller and its worker, even when the worker changes directory.
const {registerHooks}=require('node:module')
registerHooks({
  resolve(specifier,context,next){
    if(specifier==='node:sqlite')throw Error('Unexpected node:sqlite in native Drizzle replay')
    return next(specifier,context)
  }
})
