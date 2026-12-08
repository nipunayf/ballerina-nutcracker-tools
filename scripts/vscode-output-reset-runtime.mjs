/** Local workbench capability; never exposed to extension-host RPC or extensions. */
export function createOutputReset(
  report = (error) => console.error('Nutcracker Output reset failed', error),
) {
  const resources = new Map();
  const channels = new Map();
  const key = (resource) => resource.toString();
  function state(resource) {
    let value = resources.get(key(resource));
    if (!value) {
      let resolve, reject;
      const ready = new Promise((accept, fail) => {
        resolve = accept;
        reject = fail;
      });
      ready.catch(() => {});
      value = {
        ready,
        resolve,
        reject,
        scoped: false,
        epoch: 0,
        blocked: 0,
        disposed: false,
        buffer: '',
        tail: Promise.resolve(),
        providers: new Set(),
        models: new Set(),
      };
      resources.set(key(resource), value);
    }
    return value;
  }
  function enqueue(value, operation) {
    const next = value.tail.then(async () => {
      const writer = await value.ready;
      await writer.ready;
      if (value.disposed) throw new Error('Output reset resource disposed');
      return operation(writer);
    });
    value.tail = next;
    next.catch((error) => {
      value.blocked = Math.max(1, value.blocked);
      if (!value.failed && !value.disposed) {
        value.failed = error;
        report(error);
      }
    });
    return next;
  }
  function drain(value) {
    const text = value.buffer;
    value.buffer = '';
    return text ? enqueue(value, (writer) => writer.append(text)) : value.tail;
  }
  const api = {
    observe(resource) {
      state(resource);
    },
    register(owner, label, id, resource) {
      if (owner !== 'ballerina.nutcracker' || label !== 'Ballerina Run')
        return false;
      const value = state(resource);
      value.scoped = true;
      channels.set(id, { resource, value });
      return true;
    },
    hasChannel(id) {
      return channels.has(id);
    },
    attach(resource, writer) {
      const value = state(resource);
      value.writer = writer;
      value.resolve(writer);
      if (value.scoped && value.buffer) writer.schedule();
    },
    log(resource, text) {
      const value = resources.get(key(resource));
      if (!value?.scoped || value.disposed) return false;
      if (!value.failed) {
        value.buffer += text;
        value.writer?.schedule();
      }
      return true;
    },
    flush(resource) {
      const value = resources.get(key(resource));
      return value?.scoped && !value.disposed ? drain(value) : undefined;
    },
    clear(id) {
      const entry = channels.get(id);
      if (!entry) return undefined;
      const { value } = entry;
      // Boundary is synchronous, even if attachment/initialization is pending.
      value.epoch++;
      value.blocked++;
      for (const provider of value.providers) {
        provider.nutcrackerWantWatch ||= provider.watching;
        provider.unwatch();
      }
      for (const model of value.models) model.suspend();
      drain(value);
      return enqueue(value, async (writer) => {
        await Promise.all([...value.models].map((model) => model.settle()));
        if (value.disposed) throw new Error('Output reset resource disposed');
        await writer.truncate();
        if (value.disposed) throw new Error('Output reset resource disposed');
        for (const provider of value.providers) {
          provider.reset(0);
          provider.etag = undefined;
        }
        for (const model of value.models) model.clear();
        value.blocked--;
        if (!value.blocked) {
          for (const provider of value.providers) {
            if (provider.nutcrackerWantWatch) {
              provider.nutcrackerWantWatch = false;
              provider.watch();
            }
          }
          for (const model of value.models) model.refresh();
        }
      });
    },
    ticket(resource) {
      const value = resources.get(key(resource));
      return value?.scoped ? { value, epoch: value.epoch } : undefined;
    },
    valid(token) {
      return (
        !token ||
        (!token.value.disposed &&
          !token.value.blocked &&
          token.value.epoch === token.epoch)
      );
    },
    guard(token, result) {
      return {
        name: result.name,
        get content() {
          return api.valid(token) ? result.content : '';
        },
        consume() {
          if (api.valid(token)) result.consume();
        },
      };
    },
    bindProvider(provider) {
      const value = resources.get(key(provider.resource));
      if (!value?.scoped) return;
      value.providers.add(provider);
      if (value.blocked) {
        provider.nutcrackerWantWatch ||= provider.watching;
        provider.unwatch();
      }
      return () => value.providers.delete(provider);
    },
    deferWatch(provider) {
      const value = resources.get(key(provider.resource));
      if (!value?.scoped || !value.blocked) return false;
      provider.nutcrackerWantWatch = true;
      return true;
    },
    mayPoll(provider, token) {
      return !token || (api.valid(token) && provider.watching);
    },
    bindModel(resource, model) {
      const value = resources.get(key(resource));
      if (!value?.scoped) return;
      value.models.add(model);
      if (value.blocked) model.suspend();
      return () => value.models.delete(model);
    },
    dispose(id) {
      const entry = channels.get(id);
      if (!entry) return;
      const { resource, value } = entry;
      value.disposed = true;
      value.epoch++;
      for (const provider of value.providers) provider.unwatch();
      for (const model of value.models) model.suspend();
      value.reject(new Error('Output reset resource disposed'));
      channels.delete(id);
      resources.delete(key(resource));
    },
    release(resource) {
      for (const [id, entry] of channels)
        if (key(entry.resource) === key(resource)) api.dispose(id);
      resources.delete(key(resource));
    },
  };
  return api;
}

/** Exact pinned-bundle edits. Every anchor must occur once; no heuristic patching. */
export function transformWorkbench(source) {
  const runtime = '__nutcrackerOutputReset';
  function replace(oldText, newText) {
    if (source.split(oldText).length !== 2)
      throw new Error(
        `Output reset anchor is not unique: ${oldText.slice(0, 90)}`,
      );
    source = source.replace(oldText, newText);
  }
  // Both transport customers share the same resource capability, not an RPC.
  replace(
    'c=A.revive(t);return fe.as(SI.OutputChannels)',
    `c=A.revive(t);${runtime}.register(n,e,a,c);return fe.as(SI.OutputChannels)`,
  );
  replace(
    'async $update(e,t,i){let n=this._getChannel(e);',
    `async $update(e,t,i){if(${runtime}.hasChannel(e)){if(t===2)throw new Error("Scoped Output replace is unsupported");if(t===3)return ${runtime}.clear(e)}let n=this._getChannel(e);`,
  );
  replace(
    'async $dispose(e){this._getChannel(e)?.dispose()}',
    `async $dispose(e){${runtime}.dispose(e);this._getChannel(e)?.dispose()}`,
  );
  // Own a reset-aware BufferLogger subclass and an explicit FileLogger capability.
  // Never mistake ILoggerService.getLogger for FileLogger or access _logger.
  replace(
    'doCreateLogger(e,t,i){let n=new Iht(t);return Vft(e,this.fileService).then(()=>n.logger=new dGt(e,n.getLevel(),!!i?.donotUseFormatters,this.fileService)),n}',
    `doCreateLogger(e,t,i){${runtime}.observe(e);let n=new(class extends Iht{log(t,i){if(!${runtime}.log(e,i))super.log(t,i)}flush(){let t=${runtime}.flush(e);if(t===void 0)super.flush();else t.catch(()=>{})}dispose(){${runtime}.release(e);super.dispose()}})(t);return Vft(e,this.fileService).then(()=>{let t=new dGt(e,n.getLevel(),!!i?.donotUseFormatters,this.fileService);${runtime}.attach(e,{ready:t.initializePromise,schedule:()=>t.flushDelayer.trigger(()=>${runtime}.flush(e)).catch(()=>{}),append:async i=>{let n=await t.loadContent();n.length>aKs&&(await this.fileService.writeFile(t.getBackupResource(),Ve.fromString(n)),n="");await this.fileService.writeFile(e,Ve.fromString(n+i))},truncate:()=>this.fileService.writeFile(e,Ve.fromString(""))});n.logger=t}),n}`,
  );
  // Freeze provider polling and fence both returned text and deferred consumption.
  replace(
    'this.resource=t,this.syncDelayer=new Nc(500),this._register(j(()=>this.unwatch()))',
    `this.resource=t,this.syncDelayer=new Nc(500),this._register(j(()=>this.unwatch()));let s=${runtime}.bindProvider(this);s&&this._register(j(s))`,
  );
  replace(
    'watch(){this.watching||(this.logService.trace("Started polling"',
    `watch(){if(${runtime}.deferWatch(this))return;this.watching||(this.logService.trace("Started polling"`,
  );
  replace(
    'poll(){let e=()=>this.doWatch().then(()=>this.poll());',
    `poll(){let t=${runtime}.ticket(this.resource);let e=()=>this.doWatch().then(()=>{if(${runtime}.mayPoll(this,t))this.poll()});`,
  );
  replace(
    'async doWatch(){try{if(!this.fileService.hasProvider(this.resource))return;let e=await this.fileService.stat(this.resource);',
    `async doWatch(){let token=${runtime}.ticket(this.resource);if(!${runtime}.valid(token))return;try{if(!this.fileService.hasProvider(this.resource))return;let e=await this.fileService.stat(this.resource);if(!${runtime}.valid(token))return;`,
  );
  replace(
    'async getContent(e){try{if(!this.fileService.hasProvider(this.resource))',
    `async getContent(e){let token=${runtime}.ticket(this.resource);try{if(!${runtime}.valid(token)||!this.fileService.hasProvider(this.resource))`,
  );
  replace(
    'let t=await this.fileService.readFile(this.resource,{position:this.endOffset}),i=t.value.toString(),',
    `let t=await this.fileService.readFile(this.resource,{position:this.endOffset});if(!${runtime}.valid(token))return{name:this.name,content:"",consume:()=>{}};let i=t.value.toString(),`,
  );
  replace(
    'return{name:this.name,content:i,consume:()=>{r||(r=!0,this.endOffset+=t.value.byteLength,this.etag=t.etag,this.logEntries.push(...n))}}',
    `return ${runtime}.guard(token,{name:this.name,content:i,consume:()=>{r||(r=!0,this.endOffset+=t.value.byteLength,this.etag=t.etag,this.logEntries.push(...n))}})`,
  );
  // File model initial loading uses the fenced provider; cancellation additionally
  // invalidates scheduled append tasks. Reset waits for initial loading to settle.
  replace(
    'this.source=i;this.fileOutput=this._register(u)}clear(){this.update(3,void 0,!0)}update(e,t,i){(this.loadModelPromise?this.loadModelPromise:Promise.resolve()).then(()=>{',
    `this.source=i;this.fileOutput=this._register(u);let s=${runtime}.bindModel(i.resource,{suspend:()=>this.cancelModelUpdate(),settle:()=>this.loadModelPromise,clear:()=>{this.cancelModelUpdate();if(this.model)this.clearContent(this.model)},refresh:()=>this.doUpdate(1,!0)});s&&this._register(j(s))}clear(){this.update(3,void 0,!0)}update(e,t,i){let token=${runtime}.ticket(this.source.resource);(this.loadModelPromise?this.loadModelPromise:Promise.resolve()).then(()=>{if(!${runtime}.valid(token))return;`,
  );
  // Factory is self-contained browser JS and executes before any service starts.
  return `var ${runtime}=(${createOutputReset.toString()})();\n` + source;
}
