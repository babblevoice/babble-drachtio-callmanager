
const expect = require( "chai" ).expect
const callmanager = require( "../../index.js" )
const call = require( "../../lib/call.js" )
const srf = require( "../mock/srf.js" )
const projectrtp = require( "@babblevoice/projectrtp" ).projectrtp
const projectrtpmessage = require( "@babblevoice/projectrtp/lib/message.js" )
const net = require( "net" )
const sipauth = require( "@babblevoice/babble-drachtio-auth" )

/* These DO NOT form part of our interface */
const clearcallmanager = require( "../../lib/callmanager.js" )._clear
const callstore = require( "../../lib/store.js" )

after( async () => {
  await projectrtp.shutdown()
} )

before( async () => {
  await projectrtp.run()
} )

/*
  Mocha does not fail a test on an unhandled rejection, so tests that check
  nothing is left to reject with no one waiting watch for them here. The
  listener goes after each test, whether it passed or not.
*/
let unhandledlistener
function watchunhandled() {
  const seen = []
  unhandledlistener = ( e ) => seen.push( e )
  process.on( "unhandledRejection", unhandledlistener )
  return seen
}
function unwatchunhandled() {
  if( unhandledlistener ) process.off( "unhandledRejection", unhandledlistener )
  unhandledlistener = undefined
}

/* All call objects should be created by the framework - but we create them to test */

describe( "call object", function() {

  afterEach( function() {
    unwatchunhandled()
    clearcallmanager()
  } )

  beforeEach( function() {
    clearcallmanager()
  } )

  it( "uas.newuac - create uas", async function() {

    const srfscenario = new srf.srfscenario()

    let newcallcalled = false
    srfscenario.options.em.on( "call.new", ( /*newcall*/ ) => {
      newcallcalled = true
    } )

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

    expect( newcallcalled ).to.be.true
    expect( call ).to.have.property( "uuid" ).that.is.a( "string" )
    expect( call ).to.have.property( "type" ).that.is.a( "string" ).to.equal( "uas" )
    expect( call ).to.have.property( "state" ).that.is.a( "object" )
    expect( call.state ).to.have.property( "trying" ).that.is.a( "boolean" ).to.be.false
    expect( call.state ).to.have.property( "ringing" ).that.is.a( "boolean" ).to.be.false
    expect( call.state ).to.have.property( "established" ).that.is.a( "boolean" ).to.be.false
    expect( call.state ).to.have.property( "canceled" ).that.is.a( "boolean" ).to.be.false
    expect( call.state ).to.have.property( "destroyed" ).that.is.a( "boolean" ).to.be.true

    expect( call ).to.have.property( "children" ) // Set - how do you test?
    expect( call ).to.have.property( "parent" ).that.is.undefined

    expect( call ).to.have.property( "vars" ).that.is.a( "object" )

    expect( call ).to.have.property( "epochs" ).that.is.a( "object" )
    expect( call.epochs ).to.have.property( "startat" ).that.is.a( "number" )
    expect( call.epochs ).to.have.property( "answerat" ).that.is.a( "number" )
    expect( call.epochs ).to.have.property( "endat" ).that.is.a( "number" )

    expect( call ).to.have.property( "channels" ).that.is.a( "object" )
    expect( call.channels ).to.have.property( "audio" ).to.be.undefined

    /* if uas */
    expect( call ).to.have.property( "network" ).that.is.a( "object" )
    expect( call.network ).to.have.property( "remote" ).that.is.a( "object" )
    expect( call.network.remote ).to.have.property( "address" ).that.is.a( "string" )
    expect( call.network.remote ).to.have.property( "port" ).that.is.a( "number" )
    expect( call.network.remote ).to.have.property( "protocol" ).that.is.a( "string" )
    expect( call ).to.have.property( "sip" ).that.is.a( "object" )
    expect( call.sip ).to.have.property( "callid" ).that.is.a( "string" )
    expect( call.sip ).to.have.property( "tags" ).that.is.a( "object" )
    expect( call.sip.tags ).to.have.property( "remote" ).that.is.a( "string" )
    expect( call.sip.tags ).to.have.property( "local" ).that.is.a( "string" )

    expect( call.hangup_cause.reason ).to.equal( "NORMAL_CLEARING" )
    expect( call.hangup_cause.sip ).to.equal( 487 )

    expect( call.state.cleaned ).to.be.true

    /* defaults are loaded from call manager */
    expect( call.options.preferedcodecs ).to.equal( "g722 ilbc pcmu pcma" )

  } )

  it( "uas.newuac - create uac", async function() {

    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    const child = await call.newuac( { "contact": "1000@dummy" } )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 2,
      "storebyuuid": 2,
      "storebyentity": 0
    } )

    expect( child ).to.have.property( "uuid" ).that.is.a( "string" )
    expect( child ).to.have.property( "type" ).that.is.a( "string" ).to.equal( "uac" )
    expect( child ).to.have.property( "state" ).that.is.a( "object" )
    expect( child.state ).to.have.property( "trying" ).that.is.a( "boolean" ).to.be.true
    expect( child.state ).to.have.property( "ringing" ).that.is.a( "boolean" ).to.be.false
    expect( child.state ).to.have.property( "established" ).that.is.a( "boolean" ).to.be.true /* becuase we awaited the newuax */
    expect( child.state ).to.have.property( "canceled" ).that.is.a( "boolean" ).to.be.false
    expect( child.state ).to.have.property( "destroyed" ).that.is.a( "boolean" ).to.be.false

    expect( child ).to.have.property( "children" ) // Set - how do you test?
    expect( child ).to.have.property( "parent" ).that.is.a( "object" )

    expect( child ).to.have.property( "vars" ).that.is.a( "object" )

    expect( child ).to.have.property( "epochs" ).that.is.a( "object" )
    expect( child.epochs ).to.have.property( "startat" ).that.is.a( "number" )
    expect( child.epochs ).to.have.property( "answerat" ).that.is.a( "number" )
    expect( child.epochs ).to.have.property( "endat" ).that.is.a( "number" )

    expect( child ).to.have.property( "channels" ).that.is.a( "object" )
    expect( child.channels ).to.have.property( "audio" ).that.is.a( "object" )
    expect( child ).to.have.property( "sip" ).that.is.a( "object" )

    /* if uac */
    expect( child ).to.not.have.property( "source" ).that.is.a( "object" )

    /* Hanging up child does not hangup parent */
    await child.hangup()
    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    /* Hangup parent */
    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

    expect( child.state ).to.have.property( "destroyed" ).that.is.a( "boolean" ).to.be.true

    expect( call.state.cleaned ).to.be.true
    expect( child.state.cleaned ).to.be.true

  } )

  it( "uas.newuac - onconnect callback is called after bridge with valid audio", async function() {

    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    let onconnectcount = 0
    let connectedcall
    let audioatconnect
    let mixepochatconnect

    const child = await call.newuac( { "contact": "1000@dummy" }, {
      "onconnect": ( c ) => {
        onconnectcount++
        connectedcall = c
        audioatconnect = c.channels.audio
        mixepochatconnect = c.epochs.mix
      }
    } )

    /* the handler ran exactly once, during newuac */
    expect( onconnectcount ).to.equal( 1 )

    /* it received the connected (child) call */
    expect( connectedcall ).to.equal( child )

    /* the audio channel was a valid object inside the handler - it must not
       go undefined/false (the regression this callback originally exposed) */
    expect( audioatconnect ).to.be.an( "object" )
    expect( child.channels.audio ).to.equal( audioatconnect )

    /* it fired AFTER the mix, i.e. once genuinely connected/bridged */
    expect( mixepochatconnect ).to.be.a( "number" ).that.is.above( 0 )

    await child.hangup()
    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

  } )

  it( "call.preconnect/postconnect - parent-leg hooks fire around the mix when a child bridges (ringall/calldevice path)", async function() {

    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    let precount = 0, postcount = 0
    let preleg, postleg
    let premixepoch, postmixepoch
    let preaudio

    /* hooks are registered on the parent (caller) leg, before the child exists */
    call.preconnect( ( c ) => {
      precount++
      preleg = c
      premixepoch = c.epochs.mix   /* not mixed yet -> 0 */
      preaudio = c.channels.audio  /* channel must be open before the mix */
    } )
    call.postconnect( ( c ) => {
      postcount++
      postleg = c
      postmixepoch = c.epochs.mix  /* mixed now -> > 0 */
    } )

    /* a normal (non-orphan) newuac - the child bridges via #answerparent */
    const child = await call.newuac( { "contact": "1000@dummy" } )

    /* each fired exactly once, received the connecting child */
    expect( precount ).to.equal( 1 )
    expect( postcount ).to.equal( 1 )
    expect( preleg ).to.equal( child )
    expect( postleg ).to.equal( child )

    /* preconnect ran BEFORE the mix, with a valid (open) audio channel;
       postconnect ran AFTER the mix */
    expect( premixepoch ).to.equal( 0 )
    expect( preaudio ).to.be.an( "object" )
    expect( postmixepoch ).to.be.a( "number" ).that.is.above( 0 )

    /* fire-once: both hooks have been cleared off the parent leg */
    expect( call.callbacks.preconnect ).to.be.undefined
    expect( call.callbacks.postconnect ).to.be.undefined

    await child.hangup()
    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

  } )

  it( "call.preconnect/postconnect - parent-leg hooks fire around adopt-and-mix (enterprise/ring-group path)", async function() {

    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    await call.answer()

    /* enterprise queues create the agent leg orphaned (no parent), so it does
       NOT bridge via #answerparent - it is later adopted by the winning caller */
    const agent = await call.newuac( { "contact": "1000@dummy", "orphan": true } )
    expect( agent.parent ).to.be.undefined

    let precount = 0, postcount = 0
    let preleg, postleg
    let premixepoch, postmixepoch
    let resolveconnected
    const connected = new Promise( ( resolve ) => { resolveconnected = resolve } )

    call.preconnect( ( c ) => {
      precount++
      preleg = c
      premixepoch = c.epochs.mix
    } )
    call.postconnect( ( c ) => {
      postcount++
      postleg = c
      postmixepoch = c.epochs.mix
      resolveconnected()
    } )

    /* the orphaned agent existing did not fire either hook */
    expect( precount ).to.equal( 0 )
    expect( postcount ).to.equal( 0 )

    /* the caller adopts-and-mixes the agent - this is the connect moment */
    call.adopt( agent, true )
    await connected

    expect( precount ).to.equal( 1 )
    expect( postcount ).to.equal( 1 )
    expect( preleg ).to.equal( agent )
    expect( postleg ).to.equal( agent )

    /* preconnect ran before the mix, postconnect after */
    expect( premixepoch ).to.equal( 0 )
    expect( postmixepoch ).to.be.a( "number" ).that.is.above( 0 )

    /* fire-once: a second adopt-and-mix does not refire */
    expect( call.callbacks.preconnect ).to.be.undefined
    expect( call.callbacks.postconnect ).to.be.undefined
    const agent2 = await call.newuac( { "contact": "1000@dummy", "orphan": true } )
    call.adopt( agent2, true )
    expect( precount ).to.equal( 1 )
    expect( postcount ).to.equal( 1 )

    await agent2.hangup()
    await agent.hangup()
    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

  } )

  it( "uas.newuac - create uac by entity no registrar", async function() {
    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    const child = await call.newuac( { "entity": { "uri": "1000@dummy" } } )
    expect( child ).to.be.false

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

    expect( call.state.cleaned ).to.be.true
  } )

  it( "uas.newuac - create uac by entity with registrar", async function() {

    const options = {
      "registrar": {
        "contacts": async ( /* entity */ ) => {
          return {
            "username": "1000",
            "realm": "dummy.com",
            "display": "Bob",
            "uri": "1000@dummy.com",
            "contacts": [ { "contact": "sip:1000@dummy.com:5060" }, { "contact": "sip:1000@dummy.com:5060;transport=blah" } ]
          }
        }
      }
    }

    const srfscenario = new srf.srfscenario( options )

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    call._req.setparsedheader( "remote-party-id", {
      "name": "",
      "uri": "",
      "user": "0123456789",
      "host": "someotherrealm.com",
      "params": { "privacy": false },
      "type": "callerid"
    } )

    /* when newuacv returns, only one of the contacts should hacve succeeded */
    const child = await call.newuac( { "entity": { "uri": "1000@dummy" } } )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 2,
      "storebyuuid": 2,
      "storebyentity": 1
    } )

    const e = await child.entity
    expect( e.ccc ).to.equal( 1 )

    /* mock */
    let requestoptions = false

    child.parseallow( { get:() => { return "INVITE, UPDATE, OPTIONS" } } )
    child._dialog.on( "request", ( options ) => requestoptions = options )

    child.update()

    expect( requestoptions.method ).to.equal( "UPDATE" )
    expect( requestoptions.headers[ "remote-party-id" ] ).to.equal( "\"0123456789\" <sip:0123456789@someotherrealm.com>;party=called;screen=yes" )

    /* simulate wire to propogate hangup */
    await call.hangup( call.hangupcodes.NORMAL_CLEARING, false, "wire" )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

    expect( srfscenario.options.srf._createuaccount ).to.equal( 2 )

    expect( call.state.cleaned ).to.be.true
    expect( child.state.cleaned ).to.be.true

  } )

  it( "uas.newuac - create uac by entity with max limit and registrar", async function() {

    const options = {
      "registrar": {
        "contacts": async ( /* entity */ ) => {
          return {
            "username": "1000",
            "realm": "dummy.com",
            "display": "Bob",
            "uri": "1000@dummy.com",
            "contacts": [ { "contact": "sip:1000@dummy.com:5060" }, { "contact": "sip:1000@dummy.com:5060;transport=blah" } ]
          }
        }
      }
    }

    const srfscenario = new srf.srfscenario( options )

    const inboundcall = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    const child = await inboundcall.newuac( { "entity": { "uri": "1000@dummy", "max": 1 } } )

    const child2 = await call.newuac( { "entity": { "uri": "1000@dummy", "max": 1 } } )
    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 2,
      "storebyuuid": 2,
      "storebyentity": 1
    } )

    const child3newcalls = []
    await call.newuac( { "entity": { "uri": "1000@dummy" } }, { early:( c ) => child3newcalls.push( c ) } )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 4,
      "storebyuuid": 4,
      "storebyentity": 1
    } )

    await Promise.all( [
      child3newcalls[ 0 ].hangup(),
      child3newcalls[ 1 ].hangup()
    ] )

    await inboundcall.hangup( call.hangupcodes.NORMAL_CLEARING, false, "wire" )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

    expect( srfscenario.options.srf._createuaccount ).to.equal( 4 )
    expect( child2 ).to.be.false

    expect( child.state.cleaned ).to.be.true
    expect( child3newcalls[ 0 ].state.cleaned ).to.be.true
    expect( child3newcalls[ 1 ].state.cleaned ).to.be.true

  } )

  it( "uas.newuac detatch from parent", async function() {

    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    const child = await call.newuac( { "contact": "1000@dummy" } )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 2,
      "storebyuuid": 2,
      "storebyentity": 0
    } )

    child.detach()
    await child.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

    expect( call.state.cleaned ).to.be.true
    expect( child.state.cleaned ).to.be.true
  } )

  it( "uas.newuac - 486", async function() {

    const srfscenario = new srf.srfscenario()
    srfscenario.oncreateUAC( () => {
      throw { "status": 486 }
    } )

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    const children = [] 
    const child = await call.newuac( { "contact": "1000@dummy" }, { "early": ( c ) => {
      children.push( c )
    }
    } )

    expect( children.length ).to.equal( 1 )
    expect( children[ 0 ].hangup_cause.sip ).equal( 486 )
    expect( children[ 0 ].hangup_cause.reason ).equal( "USER_BUSY" )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

    expect( call.state.cleaned ).to.be.true
    expect( child.state.cleaned ).to.be.true
  } )


  it( "uas.newuac - timeout", async function() {

    const srfscenario = new srf.srfscenario()
    srfscenario.options.srf.newuactimeout = 20 /* longer than our uactimeout */

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    const children = [] 
    const child = await call.newuac( { "contact": "1000@dummy", "uactimeout": 10 }, { "early": ( c ) => {
      children.push( c )
    }
    } ) /* overide default - very short */

    expect( child.destroyed ).to.be.true
    expect( children.length ).to.equal( 1 )
    expect( children[ 0 ].destroyed ).to.be.true

    expect( children[ 0 ].hangup_cause.sip ).equal( 408 )
    expect( children[ 0 ].hangup_cause.reason ).equal( "REQUEST_TIMEOUT" )
    expect( children[ 0 ].hangup_cause.src ).equal( "us" )

    /* when we get here the clean up is on teh event loop */
    await new Promise( resolve => setTimeout( resolve, 100 ) )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

    expect( call.state.cleaned ).to.be.true
    expect( child.state.cleaned ).to.be.true
  } )

  it( "uas.newuac - createUAC never settles - watchdog forces return", async function() {

    const srfscenario = new srf.srfscenario()
    /* simulate a far end that never sends a final response and never honours
       CANCEL: createUAC never resolves or rejects. Without the settle watchdog
       newuac would hang here forever (and this test would hit the mocha timeout). */
    srfscenario.oncreateUAC( () => new Promise( () => {} ) )

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    const start = Date.now()
    const child = await call.newuac( { "contact": "1000@dummy", "uactimeout": 50 } )
    const elapsed = Date.now() - start

    /* the watchdog must make newuac return promptly (~uactimeout) rather than
       block on the never-settling createUAC */
    expect( elapsed ).to.be.below( 1000 )

    expect( child.destroyed ).to.be.true
    expect( child.hangup_cause.sip ).to.equal( 408 )
    expect( child.hangup_cause.reason ).to.equal( "REQUEST_TIMEOUT" )
    expect( child.hangup_cause.src ).to.equal( "us" )

    /* clean up runs on the event loop */
    await new Promise( resolve => setTimeout( resolve, 100 ) )

    await call.hangup()

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )

    expect( call.state.cleaned ).to.be.true
    expect( child.state.cleaned ).to.be.true
  } )

  it( "uas.newuac - child remote hangup", async function() {

    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    const child = await call.newuac( { "contact": "1000@dummy" } )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 2,
      "storebyuuid": 2,
      "storebyentity": 0
    } )

    expect( child.established ).to.be.true

    /* mock destroy from network */
    child._dialog.destroy()

    await child.waitforhangup()

    expect( child.hangup_cause.sip ).equal( 487 )
    expect( child.hangup_cause.reason ).equal( "NORMAL_CLEARING" )
    expect( child.hangup_cause.src ).equal( "wire" )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 0
    } )

    await call.hangup()
    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )


    expect( child.state ).to.have.property( "destroyed" ).that.is.a( "boolean" ).to.be.true

    expect( call.state.cleaned ).to.be.true
    expect( child.state.cleaned ).to.be.true

  } )

  it( "uas.newuac - new call event", async function() {

    const srfscenario = new srf.srfscenario()

    let eventhappened = false
    srfscenario.options.em.on( "call.new", ( c ) => {
      expect( c ).to.be.an.instanceof( call )
      expect( c.type ).to.be.an( "string" ).to.be.equal( "uas" )
      eventhappened = true
    } )

    const inbound = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    expect( eventhappened ).to.be.true

    await inbound.hangup()
  } )

  it( "uas.newuac - ringing event", async function() {

    const srfscenario = new srf.srfscenario()

    let eventhappened = false
    srfscenario.options.em.on( "call.ringing", ( c ) => {
      expect( c ).to.be.an.instanceof( call )
      expect( c.type ).to.be.an( "string" ).to.be.equal( "uas" )
      eventhappened = true

    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    /* signal ringing (this would normally come from the other side) */
    c.ring()

    expect( eventhappened ).to.be.true

    await c.hangup()

  } )

  it( "uas.newuac - destroyed event", async function() {

    const srfscenario = new srf.srfscenario()

    let eventhappened = false

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    c.on( "call.destroyed", ( /*c*/ ) => {
      eventhappened = true
    } )

    expect( eventhappened ).to.be.false
    await c.hangup()
    expect( eventhappened ).to.be.true
  } )

  it( "uas - a caller who hangs up before we are listening to the dialog is still hung up", async function() {

    /* srf answers a BYE that arrives in the same read as the confirmation of
       our 200 OK before the code after "await createUAS" runs - so the dialog
       we are handed has already gone and its "destroy" has already fired */
    const srfscenario = new srf.srfscenario()
    srfscenario.oncreateUAS( () => {
      const d = new srf.dialog()
      d.connected = false
      return d
    } )

    const events = []
    srfscenario.options.em.on( "call.answered", () => events.push( "answered" ) )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    const destroyed = new Promise( ( resolve ) => {
      c.on( "call.destroyed", () => { events.push( "destroyed" ); resolve() } )
    } )

    await c.answer()
    await destroyed

    expect( events ).to.deep.equal( [ "answered", "destroyed" ] )
    expect( c.hangup_cause.src ).to.equal( "wire" )
    expect( c.hangup_cause.reason ).to.equal( "NORMAL_CLEARING" )
  } )

  it( "uas - a caller who hangs up as the callee answers takes the callee leg down too", async function() {

    /* the leak this was found through: caller rings an extension, callee
       answers, we answer the caller - and the caller's BYE comes back in the
       same read. The callee leg must not be left up with nobody on it */
    const srfscenario = new srf.srfscenario()
    srfscenario.oncreateUAS( () => {
      const d = new srf.dialog()
      d.connected = false
      return d
    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    const callerdestroyed = new Promise( ( resolve ) => c.on( "call.destroyed", resolve ) )

    const child = await c.newuac( { "contact": "1000@dummy" } )
    const childdestroyed = new Promise( ( resolve ) => {
      if( child.destroyed ) return resolve()
      child.on( "call.destroyed", resolve )
    } )

    await Promise.all( [ callerdestroyed, childdestroyed ] )

    expect( c.hangup_cause.src ).to.equal( "wire" )
    expect( c.destroyed ).to.be.true
    expect( child.destroyed ).to.be.true
  } )

  it( "uac - a callee who answers and hangs up before we are listening is treated as gone, and the caller is not answered", async function() {

    const srfscenario = new srf.srfscenario()

    let uascreated = false
    srfscenario.oncreateUAS( () => {
      uascreated = true
      return new srf.dialog()
    } )

    srfscenario.oncreateUAC( () => {
      const d = new srf.dialog( new srf.req() )
      d.connected = false
      return d
    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    let failed = false
    const child = await c.newuac( { "contact": "1000@dummy" }, { "fail": () => { failed = true } } )

    expect( child.destroyedcancelledorhungup ).to.be.ok
    expect( child.hangup_cause.src ).to.equal( "wire" )
    expect( failed ).to.be.true
    expect( uascreated ).to.be.false
    expect( c.established ).to.be.false

    await c.hangup()
  } )

  it( "uas - a dialog that is still connected is left alone", async function() {

    const srfscenario = new srf.srfscenario()
    srfscenario.oncreateUAS( () => {
      const d = new srf.dialog()
      d.connected = true
      return d
    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    await c.answer()
    await new Promise( ( resolve ) => setTimeout( resolve, 20 ) )

    expect( c.destroyed ).to.be.false
    expect( c.established ).to.be.true

    await c.hangup()
  } )

  it( "uas.newuac - answered and destroyed event", async function() {

    const srfscenario = new srf.srfscenario()

    let eventhappened = false
    srfscenario.options.em.on( "call.answered", ( c ) => {
      expect( c ).to.be.an.instanceof( call )
      expect( c.type ).to.be.an( "string" ).to.be.equal( "uas" )
      eventhappened = true
    } )

    srfscenario.options.em.on( "call.destroyed", ( /*c*/ ) => {
      eventhappened = false
    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    /* signal answered (this could be called for a ivr or a bridged call) */
    await c.answer()

    expect( eventhappened ).to.be.true

    await c.hangup()

    expect( eventhappened ).to.be.false
  } )

  it( "uas.answer - hung up while our 200 is being sent, the dialog is ended", async function() {

    const srfscenario = new srf.srfscenario()

    const d = new srf.dialog()
    let destroycount = 0
    const destroy = d.destroy.bind( d )
    d.destroy = ( cb ) => {
      destroycount++
      return destroy( cb )
    }

    let answered = false
    srfscenario.options.em.on( "call.answered", () => { answered = true } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    /* e.g. the other leg hung up in the same read from drachtio as the 200 went */
    srfscenario.oncreateUAS( async () => {
      await c.hangup()
      return d
    } )

    await c.answer()

    expect( destroycount ).to.equal( 1 )
    expect( answered ).to.be.false
    expect( c.established ).to.be.false
    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )
  } )

  it( "uas.answer - a BYE handled before createUAS resolves hangs the call up", async function() {

    const srfscenario = new srf.srfscenario()

    srfscenario.oncreateUAS( async () => {
      const d = new srf.dialog()
      /* drachtio-srf has already emitted destroy, with nobody listening */
      d.connected = false
      return d
    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    await c.answer()
    await c.waitforhangup()

    expect( c.hangup_cause.src ).to.equal( "wire" )
    expect( c.hangup_cause.reason ).to.equal( "NORMAL_CLEARING" )
    expect( c.state.cleaned ).to.be.true
  } )

  it( "uas.newuac - authed event", async function() {

    const options = {
      "userlookup": async ( username, realm ) => {
        return {
          "secret": "zanzibar",
          "username": username,
          "realm": realm
        }
      }
    }

    const srfscenario = new srf.srfscenario( options )

    let eventhappened = false
    srfscenario.options.em.on( "call.authed", ( c ) => {
      expect( c ).to.be.an.instanceof( call )
      expect( c.type ).to.be.an( "string" ).to.be.equal( "uas" )
      eventhappened = true
    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => {
        resolve( call )
      } )
      srfscenario.inbound()
    } )

    let onsendcount = 0

    /* mock - auth example from https://datatracker.ietf.org/doc/html/draft-smith-sipping-auth-examples-01 3.3*/
    c._req.msg.uri = "sip:bob@biloxi.com"
    c._req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi.com", "host": "biloxi.com" } )

    c._res.onsend( ( code, /*msg*/ ) => {

      if( 407 == code ) {

        c._auth._nonce = "dcd98b7102dd2f0e8b11d0f600bfb0c093"
        c._auth._opaque = "5ccc069c403ebaf9f0171e9517f40e41"
        
        /* We would normally look here to get nonce and opaque - howevere we are frigging it */
        //let request = msg.headers[ "Proxy-Authenticate" ]
        let request = "Digest realm=\"biloxi.com\", algorithm=MD5, qop=\"auth\", nonce=\"dcd98b7102dd2f0e8b11d0f600bfb0c093\", opaque=\"5ccc069c403ebaf9f0171e9517f40e41\", stale=false"

        /* The items a uac will add */
        request += ", username=\"bob\", nc=00000001,cnonce=\"0a4f113b\","
        request += " uri=\"sip:bob@biloxi.com\","
        request += " response=\"89eb0059246c02b2f6ee02c7961d5ea3\""

        srfscenario.req.set( "Proxy-Authorization", request )


        c._onauth( srfscenario.req, srfscenario.res )

      }

      onsendcount++
    } )

    /* signal answered (this could be called for a ivr or a bridged call) */
    let shouldnothappen = false
    try{ 
      await c.auth()
    } catch( e ) {
      shouldnothappen = true
    }
    await c.hangup()

    expect( eventhappened ).to.be.true
    expect( shouldnothappen ).to.be.false
    expect( c.hangup_cause.reason ).to.equal( "NORMAL_CLEARING" )
    expect( c.hangup_cause.src ).to.equal( "us" )
    expect( c.state.destroyed ).to.equal( true )
    expect( c.state.authed ).to.equal( true )
    const e = await c.entity
    expect( e.username ).to.equal( "bob" )
    expect( e.realm ).to.equal( "biloxi.com" )
    expect( e.uri ).to.equal( "bob@biloxi.com" )
    expect( onsendcount ).to.equal( 2 )

  } )

  it( "uas.newuac - auth failed", async function() {

    const options = {
      "userlookup": async ( username, realm ) => {
        return {
          "secret": "zanzibar",
          "username": username,
          "realm": realm
        }
      }
    }

    const srfscenario = new srf.srfscenario( options )

    let eventhappened = false
    srfscenario.options.em.on( "call.authed.failed", ( c ) => {
      expect( c ).to.be.an.instanceof( call )
      expect( c.type ).to.be.an( "string" ).to.be.equal( "uas" )
      eventhappened = true
    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => {

        let onsendcount = 0
        /* mock -
        auth example from https://datatracker.ietf.org/doc/html/draft-smith-sipping-auth-examples-01 3.3*/
        call._req.msg.uri = "sip:bob@biloxi.com"
        call._req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi.com", "host": "biloxi.com" } )
        call._auth._nonce = "dcd98b7102dd2f0e8b11d0f600bfb0c093"
        call._auth._opaque = "5ccc069c403ebaf9f0171e9517f40e41"

        call._res.onsend( ( code, msg ) => {

          if( 0 == onsendcount ) {
            let request = msg.headers[ "Proxy-Authenticate" ]

            /* The items a uac will add */
            request += ", username=\"bob\", nc=00000001,cnonce=\"0a4f113b\","
            request += " uri=\"sip:bob@biloxi.com\","
            request += " response=\"89eb0059246c02b2f6ee02c7961d5ea\""

            srfscenario.req.set( "Proxy-Authorization", request )


            call._onauth( srfscenario.req, srfscenario.res )

          } else if( 1 == onsendcount ) {
            resolve( call )
          }

          onsendcount++
        } )

        /* signal answered (this could be called for a ivr or a bridged call) */
        await call.auth()
      } )
      srfscenario.inbound()
    } )

    await c.waitforhangup()

    expect( eventhappened ).to.be.true
    expect( c.hangup_cause.reason ).to.equal( "FORBIDDEN" )
    expect( c.hangup_cause.src ).to.equal( "us" )
    expect( c.state.destroyed ).to.equal( true )
    expect( c.state.authed ).to.equal( false )
  } )

  /*
    Credentials as a phone sends them. Auth example from
    https://datatracker.ietf.org/doc/html/draft-smith-sipping-auth-examples-01 3.3
  */
  const nonce = "dcd98b7102dd2f0e8b11d0f600bfb0c093"
  const opaque = "5ccc069c403ebaf9f0171e9517f40e41"
  const goodresponse = "89eb0059246c02b2f6ee02c7961d5ea3"

  function credentials( response, n = nonce, o = opaque, nc = "00000001" ) {
    return `Digest realm="biloxi.com", algorithm=MD5, qop="auth", nonce="${n}", opaque="${o}", ` +
      `username="bob", nc=${nc}, cnonce="0a4f113b", uri="sip:bob@biloxi.com", response="${response}"`
  }

  /**
   * The nonce and opaque of a challenge we sent.
   * @param { object } msg - as sent with the 407
   * @returns { { n: string, o: string, stale: boolean } }
   */
  function challenge( msg ) {
    const header = msg.headers[ "Proxy-Authenticate" ]
    return {
      n: /nonce="([^"]+)"/.exec( header )[ 1 ],
      o: /opaque="([^"]+)"/.exec( header )[ 1 ],
      stale: /stale=true/.test( header )
    }
  }

  /* a nonce and opaque nobody here gave: the challenge from the phone's last call, say */
  const oldnonce = "0123456789abcdef0123456789abcdef"
  const oldopaque = "fedcba9876543210fedcba9876543210"

  describe( "uas.newuac - credentials on the first INVITE", function() {

    /*
      A phone that already has a nonce (from the registrar) puts its answer in
      the first INVITE. auth() must resolve only if it passes: callers (e.g.
      babble-sip's shared numbers) carry on as if the call is authed once it
      returns.
    */

    /**
     * Start an inbound call carrying these credentials and run call.auth() on it.
     * @param { string } proxyauth - the Proxy-Authorization header
     * @param { function } [ prepare ] - called with the call and the codes sent, before auth()
     * @param { function } [ userlookup ] - called with the call, returns the userlookup option
     * @param { object } [ options ] - more callmanager options, e.g. a registrar
     */
    async function upfront( proxyauth, prepare = () => {}, userlookup, options = {} ) {
      let ourcall
      const lookup = userlookup ? userlookup( () => ourcall ) : async ( username, realm ) => ( { "secret": "zanzibar", username, realm } )
      const srfscenario = new srf.srfscenario( { "userlookup": lookup, ...options } )

      let failedevent = false
      srfscenario.options.em.on( "call.authed.failed", () => failedevent = true )
      let authedevent = false
      srfscenario.options.em.on( "call.authed", () => authedevent = true )

      const sent = []
      const result = await new Promise( ( resolve ) => {
        srfscenario.oncall( async ( call ) => {
          call._req.msg.uri = "sip:bob@biloxi.com"
          call._req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi.com", "host": "biloxi.com" } )
          call._req.set( "Proxy-Authorization", proxyauth )
          /* as the registrar's auth object for the phone would be */
          call._auth._realm = "biloxi.com"
          call._auth._nonce = nonce
          call._auth._opaque = opaque
          call._res.onsend( ( code ) => sent.push( code ) )
          ourcall = call
          prepare( call, srfscenario, sent )

          const started = Date.now()
          try {
            await call.auth()
            resolve( { c: call, error: undefined, ms: Date.now() - started } )
          } catch( e ) {
            resolve( { c: call, error: e, ms: Date.now() - started } )
          }
        } )
        srfscenario.inbound()
      } )

      return { ...result, sent, failedevent: () => failedevent, authedevent: () => authedevent }
    }

    it( "good credentials resolve auth() without a challenge", async function() {
      const { c, error, sent } = await upfront( credentials( goodresponse ) )

      expect( error ).to.be.undefined
      expect( c.state.authed ).to.be.true
      expect( ( await c.entity ).uri ).to.equal( "bob@biloxi.com" )
      expect( sent ).to.not.include( 407 )
      expect( c._timers.auth ).to.not.be.ok

      await c.hangup()
    } )

    it( "bad credentials reject auth() with 403 and end the call", async function() {
      /* the auth promise must not be left for the cleanup in hangup to reject */
      const unhandled = watchunhandled()

      const { c, error, ms, sent, failedevent } = await upfront( credentials( "00000000000000000000000000000000" ) )

      expect( ms ).to.be.below( 1000 )
      expect( error ).to.be.an( "error" )
      expect( error.name ).to.equal( "SipError" )
      expect( error.code ).to.equal( 403 )
      expect( error.message ).to.equal( "Bad Auth" )
      expect( failedevent() ).to.be.true
      expect( sent ).to.not.include( 407 )

      await c.waitforhangup()
      await new Promise( ( resolve ) => setImmediate( resolve ) )
      unwatchunhandled()

      expect( c.hangup_cause.reason ).to.equal( "FORBIDDEN" )
      expect( c.state.destroyed ).to.be.true
      expect( c.state.authed ).to.be.false
      expect( c._timers.auth ).to.be.undefined
      expect( unhandled ).to.deep.equal( [] )
    } )

    it( "a stale nonce is challenged again and auth() waits for the answer", async function() {
      let answered = false

      const { c, error, sent } = await upfront( credentials( goodresponse ), ( call, srfscenario, codes ) => {
        /* the nonce has been used too often */
        call._auth._maxcnonces = -1

        call._res.onsend( ( code, msg ) => {
          codes.push( code )
          if( 407 !== code ) return
          expect( msg.headers[ "Proxy-Authenticate" ] ).to.include( "stale=true" )

          /* the phone answers the new challenge a little later */
          setTimeout( () => {
            call._auth._maxcnonces = 50
            const n = /nonce="([^"]+)"/.exec( msg.headers[ "Proxy-Authenticate" ] )[ 1 ]
            const o = /opaque="([^"]+)"/.exec( msg.headers[ "Proxy-Authenticate" ] )[ 1 ]
            const response = call._auth.calcauthhash( "bob", "zanzibar", "biloxi.com", "sip:bob@biloxi.com", "INVITE", "0a4f113b", "00000001" )

            answered = true
            srfscenario.req.set( "Proxy-Authorization", credentials( response, n, o ) )
            call._onauth( srfscenario.req, srfscenario.res )
          }, 50 )
        } )
      } )

      /* not resolved on the 407 itself, only once the answer passed */
      expect( answered ).to.be.true
      expect( error ).to.be.undefined
      expect( sent ).to.deep.equal( [ 407 ] )
      expect( c.state.authed ).to.be.true

      await c.hangup()
    } )

    it( "a stale nonce never answered rejects auth() with 408 when the auth timer fires", async function() {
      /* the auth timer is 5 s */
      this.timeout( 8000 )

      const { c, error, ms, sent } = await upfront( credentials( goodresponse ), ( call ) => {
        call._auth._maxcnonces = -1
      } )

      expect( sent[ 0 ] ).to.equal( 407 )
      expect( ms ).to.be.within( 4900, 6000 )
      expect( error ).to.be.an( "error" )
      expect( error.code ).to.equal( 408 )
      expect( error.message ).to.equal( "Auth timed out" )

      await c.waitforhangup()
      expect( c.hangup_cause.reason ).to.equal( "REQUEST_TIMEOUT" )
      expect( c.state.authed ).to.be.false
      expect( c.state.destroyed ).to.be.true
    } )

    it( "a userlookup that fails rejects auth() with its error, and nothing is left unhandled", async function() {
      const unhandled = watchunhandled()

      const { c, error } = await upfront( credentials( goodresponse ), undefined,
        () => async () => { throw new Error( "lookup failed" ) } )

      expect( error ).to.be.an( "error" )
      expect( error.message ).to.equal( "lookup failed" )

      /* the caller hangs up, which settles what auth() left behind */
      await c.hangup()
      await new Promise( ( resolve ) => setImmediate( resolve ) )
      unwatchunhandled()

      expect( c.state.authed ).to.be.false
      expect( c._timers.auth ).to.not.be.ok
      expect( unhandled ).to.deep.equal( [] )
    } )

    it( "a call that ends during the user lookup is not authed", async function() {
      const unhandled = watchunhandled()

      /* the phone hangs up (or the auth timer fires) while we look the user up */
      const { c, error, authedevent } = await upfront( credentials( goodresponse ), undefined,
        ( ourcall ) => async ( username, realm ) => {
          await ourcall().hangup()
          return { "secret": "zanzibar", username, realm }
        } )
      await new Promise( ( resolve ) => setImmediate( resolve ) )
      unwatchunhandled()

      expect( error ).to.be.an( "error" )
      expect( error.code ).to.equal( 408 )
      expect( c.state.destroyed ).to.be.true
      expect( c.state.authed ).to.be.false
      expect( c._entity ).to.be.undefined
      expect( authedevent() ).to.be.false
      expect( unhandled ).to.deep.equal( [] )
    } )

    it( "a call cancelled before auth() rejects at once with 408, not when the auth timer fires", async function() {
      const unhandled = watchunhandled()

      /* the phone CANCELs while the caller is still busy (database lookups) */
      const { c, error, ms, authedevent } = await upfront( credentials( goodresponse ), ( call ) => {
        call._oncanceled()
      } )
      await new Promise( ( resolve ) => setImmediate( resolve ) )
      unwatchunhandled()

      expect( ms ).to.be.below( 1000 )
      expect( error ).to.be.an( "error" )
      expect( error.code ).to.equal( 408 )
      expect( error.message ).to.equal( "Call ended before auth" )
      expect( c.state.authed ).to.be.false
      expect( authedevent() ).to.be.false
      expect( c._timers.auth ).to.not.be.ok
      expect( unhandled ).to.deep.equal( [] )
    } )

    it( "a registrar that throws leaves no auth timer or promise behind", async function() {
      const unhandled = watchunhandled()

      /* credentials for another nonce, so the registrar is asked for its auth */
      const registrar = {
        getauth: () => { throw new Error( "registrar broke" ) }
      }
      const { c, error } = await upfront( credentials( goodresponse, "aaaa", "bbbb" ), undefined, undefined, { registrar } )

      expect( error ).to.be.an( "error" )
      expect( error.message ).to.equal( "registrar broke" )
      expect( c._timers.auth ).to.not.be.ok

      await c.hangup()
      await new Promise( ( resolve ) => setImmediate( resolve ) )
      unwatchunhandled()

      expect( unhandled ).to.deep.equal( [] )
    } )

    it( "credentials for a nonce the registrar gave are checked at once with its auth", async function() {
      const regauth = sipauth.create()
      regauth._realm = "biloxi.com"
      regauth._nonce = nonce
      regauth._opaque = opaque
      const registrar = { getauth: () => regauth }

      const { c, error, sent } = await upfront( credentials( goodresponse ), ( call ) => {
        /* the call's own auth has never challenged anyone */
        call._auth._nonce = oldnonce
        call._auth._opaque = oldopaque
      }, undefined, { registrar } )

      expect( error ).to.be.undefined
      expect( sent ).to.not.include( 407 )
      expect( c._auth ).to.equal( regauth )
      expect( c.state.authed ).to.be.true

      await c.hangup()
    } )

    describe( "for a nonce the registrar gave", function() {

      /*
        A first INVITE can answer only the registrar's challenge: the call's
        own auth has challenged nobody yet. So its credentials are checked
        with the registrar's auth, and these are the cases a first INVITE
        meets in production.
      */
      let regauth, asked
      const registrar = { getauth: () => { asked++; return regauth } }
      beforeEach( () => {
        asked = 0
        regauth = sipauth.create()
        regauth._realm = "biloxi.com"
        regauth._nonce = nonce
        regauth._opaque = opaque
      } )

      /**
       * The call's own auth has never challenged anyone.
       * @param { function } [ more ] - prepare more, as upfront's prepare
       */
      function owndiffers( more = () => {} ) {
        return ( call, srfscenario, sent ) => {
          call._auth._nonce = oldnonce
          call._auth._opaque = oldopaque
          more( call, srfscenario, sent )
        }
      }

      it( "bad credentials reject auth() with 403 and end the call", async function() {
        const unhandled = watchunhandled()

        const { c, error, sent, failedevent, authedevent } = await upfront( credentials( "00000000000000000000000000000000" ),
          owndiffers(), undefined, { registrar } )

        expect( asked ).to.equal( 1 )
        expect( error ).to.be.an( "error" )
        expect( error.code ).to.equal( 403 )
        expect( error.message ).to.equal( "Bad Auth" )
        expect( failedevent() ).to.be.true
        expect( authedevent() ).to.be.false
        expect( sent ).to.not.include( 407 )

        await c.waitforhangup()
        await new Promise( ( resolve ) => setImmediate( resolve ) )
        unwatchunhandled()

        expect( c.hangup_cause.reason ).to.equal( "FORBIDDEN" )
        expect( c.state.authed ).to.be.false
        expect( c._entity ).to.be.undefined
        expect( c._timers.auth ).to.be.undefined
        expect( unhandled ).to.deep.equal( [] )
      } )

      it( "a stale nonce is challenged again by the registrar's auth, and auth() waits for the answer", async function() {
        let answered = false

        const { c, error, sent } = await upfront( credentials( goodresponse ), owndiffers( ( call, srfscenario, codes ) => {
          /* the registrar's nonce has been used too often */
          regauth._maxcnonces = -1

          call._res.onsend( ( code, msg ) => {
            codes.push( code )
            if( 407 !== code ) return

            const { n, o, stale } = challenge( msg )
            expect( stale ).to.be.true
            expect( n ).to.not.equal( nonce )
            expect( n ).to.equal( regauth._nonce )

            /* the phone answers the new challenge a little later */
            setTimeout( () => {
              regauth._maxcnonces = 50
              const response = regauth.calcauthhash( "bob", "zanzibar", "biloxi.com", "sip:bob@biloxi.com", "INVITE", "0a4f113b", "00000001" )

              answered = true
              srfscenario.req.set( "Proxy-Authorization", credentials( response, n, o ) )
              call._onauth( srfscenario.req, srfscenario.res )
            }, 50 )
          } )
        } ), undefined, { registrar } )

        /* not resolved on the 407 itself, only once the answer passed */
        expect( answered ).to.be.true
        expect( error ).to.be.undefined
        expect( sent ).to.deep.equal( [ 407 ] )
        expect( c._auth ).to.equal( regauth )
        /* the answer is to the registrar's auth, which the call now has */
        expect( asked ).to.equal( 1 )
        expect( c.state.authed ).to.be.true
        expect( ( await c.entity ).uri ).to.equal( "bob@biloxi.com" )

        await c.hangup()
      } )

      it( "a userlookup that fails rejects auth() with its error, and nothing is left unhandled", async function() {
        const unhandled = watchunhandled()

        const { c, error, authedevent } = await upfront( credentials( goodresponse ), owndiffers(),
          () => async () => { throw new Error( "lookup failed" ) }, { registrar } )

        expect( asked ).to.equal( 1 )
        expect( error ).to.be.an( "error" )
        expect( error.message ).to.equal( "lookup failed" )

        /* the caller hangs up, which settles what auth() left behind */
        await c.hangup()
        await new Promise( ( resolve ) => setImmediate( resolve ) )
        unwatchunhandled()

        expect( c.state.authed ).to.be.false
        expect( authedevent() ).to.be.false
        expect( c._timers.auth ).to.not.be.ok
        expect( unhandled ).to.deep.equal( [] )
      } )

      it( "a call that ends during the user lookup is not authed", async function() {
        const unhandled = watchunhandled()

        const { c, error, authedevent } = await upfront( credentials( goodresponse ), owndiffers(),
          ( ourcall ) => async ( username, realm ) => {
            await ourcall().hangup()
            return { "secret": "zanzibar", username, realm }
          }, { registrar } )
        await new Promise( ( resolve ) => setImmediate( resolve ) )
        unwatchunhandled()

        expect( asked ).to.equal( 1 )
        expect( error ).to.be.an( "error" )
        expect( error.code ).to.equal( 408 )
        expect( c.state.destroyed ).to.be.true
        expect( c.state.authed ).to.be.false
        expect( c._entity ).to.be.undefined
        expect( authedevent() ).to.be.false
        expect( unhandled ).to.deep.equal( [] )
      } )
    } )

    describe( "for a nonce nobody here gave (SIP-321)", function() {

      /*
        A phone may sign its first INVITE with a challenge we no longer know:
        the one from its last call (each call has its own), or one from before
        we restarted. That is not a wrong password: challenge it with a new
        nonce, and keep 403 for a wrong answer to that.
      */
      let asked
      const registrar = { getauth: () => { asked++; return undefined } }
      beforeEach( () => asked = 0 )

      /**
       * Answer our new challenge, as the phone would, once it has been sent.
       * @param { string } [ password ]
       */
      function answer( password = "zanzibar" ) {
        return ( call, srfscenario, codes ) => {
          call._res.onsend( ( code, msg ) => {
            codes.push( code )
            if( 407 !== code ) return

            const { n, o, stale } = challenge( msg )
            expect( n ).to.not.equal( nonce )
            expect( o ).to.not.equal( opaque )
            /* the old answer is not checked, so the challenge does not say it was right */
            expect( stale ).to.be.false

            setTimeout( () => {
              const response = call._auth.calcauthhash( "bob", password, "biloxi.com", "sip:bob@biloxi.com", "INVITE", "0a4f113b", "00000001" )
              srfscenario.req.set( "Proxy-Authorization", credentials( response, n, o ) )
              call._onauth( srfscenario.req, srfscenario.res )
            }, 50 )
          } )
        }
      }

      it( "are challenged with a new nonce, and auth() resolves once the answer passes", async function() {
        const { c, error, sent, failedevent } = await upfront( credentials( goodresponse, oldnonce, oldopaque ),
          answer(), undefined, { registrar } )

        expect( asked ).to.equal( 1 )
        expect( error ).to.be.undefined
        expect( sent ).to.deep.equal( [ 407 ] )
        expect( failedevent() ).to.be.false
        expect( c.state.authed ).to.be.true
        expect( ( await c.entity ).uri ).to.equal( "bob@biloxi.com" )

        await c.hangup()
      } )

      it( "are challenged with a new nonce when there is no registrar", async function() {
        const { c, error, sent } = await upfront( credentials( goodresponse, oldnonce, oldopaque ), answer() )

        expect( error ).to.be.undefined
        expect( sent ).to.deep.equal( [ 407 ] )
        expect( c.state.authed ).to.be.true

        await c.hangup()
      } )

      it( "are challenged whatever their answer, which is not checked", async function() {
        const { c, error, sent } = await upfront( credentials( "00000000000000000000000000000000", oldnonce, oldopaque ),
          answer(), undefined, { registrar } )

        expect( error ).to.be.undefined
        expect( sent ).to.deep.equal( [ 407 ] )
        expect( c.state.authed ).to.be.true

        await c.hangup()
      } )

      it( "a wrong answer to the new nonce still gets 403", async function() {
        const unhandled = watchunhandled()

        const { c, error, sent, failedevent } = await upfront( credentials( goodresponse, oldnonce, oldopaque ),
          answer( "notzanzibar" ), undefined, { registrar } )

        expect( error ).to.be.an( "error" )
        expect( error.code ).to.equal( 403 )
        expect( error.message ).to.equal( "Bad Auth" )
        expect( sent[ 0 ] ).to.equal( 407 )
        expect( failedevent() ).to.be.true

        await c.waitforhangup()
        await new Promise( ( resolve ) => setImmediate( resolve ) )
        unwatchunhandled()

        expect( c.hangup_cause.reason ).to.equal( "FORBIDDEN" )
        expect( c.state.authed ).to.be.false
        expect( c._timers.auth ).to.be.undefined
        expect( unhandled ).to.deep.equal( [] )
      } )
    } )
  } )

  describe( "uas.newuac - later credentials for a nonce nobody here gave (SIP-321)", function() {

    const options = {
      "userlookup": async ( username, realm ) => ( { "secret": "zanzibar", username, realm } )
    }

    /**
     * An inbound call from bob@biloxi.com
     * @param { object } srfscenario
     * @returns { Promise< object > }
     */
    function inbound( srfscenario ) {
      return new Promise( ( resolve ) => {
        srfscenario.oncall( async ( c ) => {
          c._req.msg.uri = "sip:bob@biloxi.com"
          c._req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi.com", "host": "biloxi.com" } )
          resolve( c )
        } )
        srfscenario.inbound()
      } )
    }

    it( "an answer to our challenge for another nonce is challenged again with a new one", async function() {
      const srfscenario = new srf.srfscenario( options )
      const c = await inbound( srfscenario )

      const challenges = []
      c._res.onsend( ( code, msg ) => {
        if( 407 !== code ) return
        const { n, o } = challenge( msg )
        challenges.push( n )

        /* first with the challenge from another call, then with ours */
        let proxyauth = credentials( goodresponse, oldnonce, oldopaque )
        if( 2 === challenges.length ) {
          const response = c._auth.calcauthhash( "bob", "zanzibar", "biloxi.com", "sip:bob@biloxi.com", "INVITE", "0a4f113b", "00000001" )
          proxyauth = credentials( response, n, o )
        }

        srfscenario.req.set( "Proxy-Authorization", proxyauth )
        c._onauth( srfscenario.req, srfscenario.res )
      } )

      await c.auth()

      expect( challenges ).to.have.lengthOf( 2 )
      expect( challenges[ 1 ] ).to.not.equal( challenges[ 0 ] )
      expect( c.state.authed ).to.be.true

      await c.hangup()
    } )

    it( "a REFER signed with a nonce nobody here gave is challenged, and the call stays up", async function() {
      const srfscenario = new srf.srfscenario( options )
      const c = await inbound( srfscenario )

      /* authed by the INVITE, then answered */
      c._req.set( "Proxy-Authorization", credentials( goodresponse ) )
      c._auth._realm = "biloxi.com"
      c._auth._nonce = nonce
      c._auth._opaque = opaque
      await c.auth()
      await c.answer()

      /**
       * Send a REFER on the call's dialog, as the phone would.
       * @param { string } proxyauth
       * @returns { Promise< Array< { code: number, msg: any } > > } what we sent back
       */
      async function refer( proxyauth ) {
        const req = new srf.req( new srf.options() )
        req.msg.method = "REFER"
        req.msg.uri = "sip:bob@biloxi.com"
        req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi.com", "host": "biloxi.com" } )
        req.setparsedheader( "refer-to", { "uri": "sip:alice@atlanta.example.com" } )
        req.set( "Proxy-Authorization", proxyauth )

        const res = new srf.res()
        const sent = []
        res.onsend( ( code, msg ) => sent.push( { code, msg } ) )

        await c._dialog.callbacks.refer( req, res )
        return sent
      }

      /* signed with the challenge from another call */
      const first = await refer( credentials( goodresponse, oldnonce, oldopaque ) )

      expect( first.map( ( s ) => s.code ) ).to.deep.equal( [ 407 ] )
      expect( c.state.destroyed ).to.be.false

      /* the phone answers with a new REFER */
      const { n, o } = challenge( first[ 0 ].msg )
      const response = c._auth.calcauthhash( "bob", "zanzibar", "biloxi.com", "sip:bob@biloxi.com", "REFER", "0a4f113b", "00000001" )
      const second = await refer( credentials( response, n, o ) )

      /* auth passed: this call has no other leg to transfer */
      expect( second.map( ( s ) => s.code ) ).to.deep.equal( [ 400 ] )
      expect( second[ 0 ].msg ).to.equal( "We have no-one to refer" )
      expect( c.state.authed ).to.be.true
      expect( c.state.destroyed ).to.be.false

      await c.hangup()
    } )

    it( "an INVITE resent after a 484 with the old nonce is a new call, challenged with a new nonce", async function() {
      /*
        Seen on hot from Poly phones: the answer to our challenge gets 484, and
        the phone resends the INVITE on the same Call-ID with the same nonce
        (nc=2). The 484 ended the first call, so the resend is a new call that
        never gave that nonce.
      */
      const srfscenario = new srf.srfscenario( { ...options, "registrar": { getauth: () => undefined } } )
      const cm = callmanager.callmanager( srfscenario.options )

      const calls = []
      const results = []
      cm.on( "call.in", async ( c ) => {
        calls.push( c )
        try {
          await c.auth()
          results.push( "authed" )
        } catch( e ) {
          results.push( e.code )
        }
      } )

      const sent = []

      /**
       * Send an INVITE on our Call-ID through the callmanager, as drachtio would.
       * @param { number } cseq
       * @param { string } [ proxyauth ]
       */
      function invite( cseq, proxyauth ) {
        const req = new srf.req( new srf.options() )
        req.msg.uri = "sip:bob@biloxi.com"
        req.set( "cseq", cseq + " INVITE" )
        req.setparsedheader( "call-id", "resent-after-484" )
        req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi.com", "host": "biloxi.com" } )
        if( proxyauth ) req.set( "Proxy-Authorization", proxyauth )

        const res = new srf.res()
        res.onsend( ( code, msg ) => sent.push( { cseq, code, msg } ) )
        srfscenario.options.srf.oninvite( req, res, () => {} )
      }

      /**
       * @param { function } done
       */
      async function waitfor( done ) {
        for( let i = 0; 200 > i && !done(); i++ ) await new Promise( ( resolve ) => setTimeout( resolve, 5 ) )
      }

      /**
       * The final response to this CSeq.
       * @param { number } cseq
       */
      async function final( cseq ) {
        await waitfor( () => sent.some( ( s ) => s.cseq === cseq && 200 <= s.code ) )
        return sent.find( ( s ) => s.cseq === cseq && 200 <= s.code )
      }

      /**
       * The answer to a challenge, as the phone works it out.
       * @param { object } c - the call that challenged
       * @param { string } nc
       */
      function answer( c, nc ) {
        return c._auth.calcauthhash( "bob", "zanzibar", "biloxi.com", "sip:bob@biloxi.com", "INVITE", "0a4f113b", nc )
      }

      /* the first call is challenged, the answer passes, and the number is incomplete */
      invite( 1 )
      const first = await final( 1 )
      expect( first.code ).to.equal( 407 )
      const { n, o } = challenge( first.msg )

      invite( 2, credentials( answer( calls[ 0 ], "00000001" ), n, o ) )
      await waitfor( () => 1 === results.length )
      expect( results ).to.deep.equal( [ "authed" ] )
      await calls[ 0 ].hangup( callmanager.hangupcodes.INVALID_NUMBER_FORMAT )
      expect( ( await final( 2 ) ).code ).to.equal( 484 )

      /* the phone resends on the same Call-ID with the same nonce */
      invite( 3, credentials( answer( calls[ 0 ], "00000002" ), n, o, "00000002" ) )
      const third = await final( 3 )

      expect( calls ).to.have.lengthOf( 2 )
      expect( calls[ 1 ] ).to.not.equal( calls[ 0 ] )
      expect( third.code ).to.equal( 407 )
      const again = challenge( third.msg )
      expect( again.n ).to.not.equal( n )

      /* and the new call is authed once the phone answers that */
      invite( 4, credentials( answer( calls[ 1 ], "00000001" ), again.n, again.o ) )
      await waitfor( () => 2 === results.length )
      expect( results ).to.deep.equal( [ "authed", "authed" ] )
      expect( calls[ 1 ].state.authed ).to.be.true

      await calls[ 1 ].hangup()
    } )
  } )

  /*
    SIP-345. callmanager's _oninvite hands a call an INVITE with its Call-ID
    and From tag (and no To tag) while it is unanswered: the phone answering
    our challenge, on a new transaction - or anybody else who knows them.
    _onauth made it the call's INVITE at once, before looking at it, and
    attached its CANCEL to the call. One with no credentials got no response,
    and our 200 went out on it rather than on the phone's; one signed for a
    nonce nobody here gave, from a From with no realm, ended the call. A
    later INVITE is now the call's only once its credentials pass; until then
    it is answered on its own transaction, and the call is left as it was.
  */
  describe( "uas.newuac - a later INVITE on a call's Call-ID and From tag (SIP-345)", function() {

    const regnonce = "aaaa0000aaaa0000aaaa0000aaaa0000"
    const regopaque = "bbbb0000bbbb0000bbbb0000bbbb0000"

    /**
     * A callmanager whose calls run auth(), and INVITEs on one Call-ID sent
     * through it as drachtio would.
     * @param { object } [ options ] - more callmanager options
     */
    function phone( options = {} ) {
      const srfscenario = new srf.srfscenario( {
        "userlookup": async ( username, realm ) => ( { "secret": "zanzibar", username, realm } ),
        ...options
      } )
      const cm = callmanager.callmanager( srfscenario.options )

      const calls = []
      const results = []
      const authstarts = []
      cm.on( "call.in", async ( c ) => {
        calls.push( c )
        try {
          await c.auth()
          results.push( "authed" )
        } catch( e ) {
          results.push( e.code )
        }
      } )
      srfscenario.options.em.on( "call.auth.start", ( a ) => authstarts.push( a ) )

      /* the INVITE each 200 goes out on */
      const answeredon = []
      srfscenario.oncreateUAS( ( req ) => {
        answeredon.push( req.get( "cseq" ) )
        return new srf.dialog( req )
      } )

      const sent = []
      const reqs = {}

      /**
       * Send an INVITE on our Call-ID through the callmanager.
       * @param { number } cseq
       * @param { string } [ proxyauth ]
       * @param { string } [ from ] - the From uri, if not bob@biloxi.com's
       */
      function invite( cseq, proxyauth, from = "sip:bob@biloxi.com" ) {
        const req = new srf.req( new srf.options() )
        req.msg.uri = "sip:bob@biloxi.com"
        req.set( "cseq", cseq + " INVITE" )
        req.setparsedheader( "call-id", "later-invite" )
        req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": from } )
        if( proxyauth ) req.set( "Proxy-Authorization", proxyauth )

        const res = new srf.res()
        res.onsend( ( code, msg ) => sent.push( { cseq, code, msg } ) )
        reqs[ cseq ] = req
        return srfscenario.options.srf.oninvite( req, res, () => {} )
      }

      /**
       * @param { function } done
       */
      async function waitfor( done ) {
        for( let i = 0; 100 > i && !done(); i++ ) await new Promise( ( resolve ) => setTimeout( resolve, 5 ) )
      }

      /**
       * The final response to this CSeq, if one comes.
       * @param { number } cseq
       */
      async function final( cseq ) {
        await waitfor( () => sent.some( ( s ) => s.cseq === cseq && 200 <= s.code ) )
        return sent.find( ( s ) => s.cseq === cseq && 200 <= s.code ) || { "code": "none" }
      }

      /**
       * Credentials answering this challenge, as the phone works them out.
       * @param { object } challenged - the final response that challenged
       * @param { string } [ password ]
       */
      function answering( challenged, password = "zanzibar" ) {
        const { n, o } = challenge( challenged.msg )
        const a = sipauth.create()
        a._nonce = n
        const response = a.calcauthhash( "bob", password, "biloxi.com", "sip:bob@biloxi.com", "INVITE", "0a4f113b", "00000001" )
        return credentials( response, n, o )
      }

      return { srfscenario, calls, results, authstarts, answeredon, sent, reqs, invite, waitfor, final, answering }
    }

    it( "a later INVITE with no credentials is challenged on its own transaction, and the call is answered on the INVITE that passes", async function() {
      const { calls, results, answeredon, reqs, invite, waitfor, final, answering } = phone()

      invite( 1 )
      expect( ( await final( 1 ) ).code ).to.equal( 407 )

      invite( 2 )
      const second = await final( 2 )
      expect( second.code ).to.equal( 407 )
      expect( calls ).to.have.lengthOf( 1 )
      expect( calls[ 0 ]._req ).to.equal( reqs[ 1 ] )

      invite( 3, answering( second ) )
      await waitfor( () => 1 === results.length )
      expect( results ).to.deep.equal( [ "authed" ] )

      await calls[ 0 ].answer()
      expect( answeredon ).to.deep.equal( [ "3 INVITE" ] )

      await calls[ 0 ].hangup()
    } )

    it( "a later INVITE on a call that is authed already is answered 403, and our 200 goes out on the INVITE that passed", async function() {
      const { calls, results, answeredon, invite, waitfor, final, answering } = phone()

      invite( 1 )
      const first = await final( 1 )
      invite( 2, answering( first ) )
      await waitfor( () => 1 === results.length )
      expect( results ).to.deep.equal( [ "authed" ] )

      invite( 3 )
      expect( ( await final( 3 ) ).code ).to.equal( 403 )

      await calls[ 0 ].answer()
      expect( answeredon ).to.deep.equal( [ "2 INVITE" ] )
      expect( calls[ 0 ].established ).to.be.true

      await calls[ 0 ].hangup()
    } )

    it( "an INVITE that comes while the first one's credentials are looked up is challenged on its own transaction, and our 200 goes out on the first", async function() {
      const regauth = sipauth.create()
      regauth._realm = "biloxi.com"
      regauth._nonce = nonce
      regauth._opaque = opaque

      let lookedup
      const lookingup = new Promise( ( resolve ) => { lookedup = resolve } )
      let release
      const released = new Promise( ( resolve ) => { release = resolve } )

      const { calls, results, answeredon, invite, waitfor, final } = phone( {
        "registrar": { getauth: () => regauth },
        "userlookup": async ( username, realm ) => {
          lookedup()
          await released
          return { "secret": "zanzibar", username, realm }
        }
      } )

      /* the phone signs its first INVITE with its registration's nonce */
      invite( 1, credentials( goodresponse ) )
      await lookingup

      invite( 2 )
      expect( ( await final( 2 ) ).code ).to.equal( 407 )

      release()
      await waitfor( () => 1 === results.length )
      expect( results ).to.deep.equal( [ "authed" ] )

      await calls[ 0 ].answer()
      expect( answeredon ).to.deep.equal( [ "1 INVITE" ] )

      await calls[ 0 ].hangup()
    } )

    it( "a later INVITE signed for a nonce nobody here gave, from a From with no realm, is answered 403 on its own transaction, and the call stays up", async function() {
      const { calls, results, invite, waitfor, final, answering } = phone()

      invite( 1 )
      const first = await final( 1 )

      invite( 2, credentials( goodresponse, oldnonce, oldopaque ), "sip:bob@10.0.0.5" )
      expect( ( await final( 2 ) ).code ).to.equal( 403 )
      expect( calls[ 0 ].destroyedcancelledorhungup ).to.not.be.ok
      expect( results ).to.deep.equal( [] )

      /* the phone's answer to our challenge still passes */
      invite( 3, answering( first ) )
      await waitfor( () => 1 === results.length )
      expect( results ).to.deep.equal( [ "authed" ] )

      await calls[ 0 ].hangup()
    } )

    it( "a later INVITE whose credentials fail is answered 403 on its own transaction, and the call ends as FORBIDDEN, as for the first INVITE's", async function() {
      const { calls, results, authstarts, invite, waitfor, final, answering } = phone()
      const failed = []

      invite( 1 )
      const first = await final( 1 )
      calls[ 0 ]._em.on( "call.authed.failed", () => failed.push( 1 ) )

      invite( 2, answering( first, "notzanzibar" ) )
      expect( ( await final( 2 ) ).code ).to.equal( 403 )
      await waitfor( () => 1 === results.length )

      expect( calls[ 0 ].destroyedcancelledorhungup ).to.be.true
      expect( calls[ 0 ].hangup_cause.reason ).to.equal( "FORBIDDEN" )
      expect( results ).to.deep.equal( [ 403 ] )
      expect( failed ).to.have.lengthOf( 1 )
      expect( calls[ 0 ]._entity ).to.be.undefined
      /* no user is given to a call for credentials that failed */
      expect( authstarts ).to.have.lengthOf( 0 )
    } )

    it( "a CANCEL for a later INVITE that has not passed leaves the call up", async function() {
      const { calls, reqs, invite, final } = phone()

      invite( 1 )
      await final( 1 )

      invite( 2 )
      await final( 2 )
      reqs[ 2 ].callbacks.cancel()

      expect( calls[ 0 ].destroyedcancelledorhungup ).to.not.be.ok

      await calls[ 0 ].hangup()
    } )

    /*
      SIP-346. A userlookup that threw for a later INVITE rejected _onauth,
      which callmanager's _oninvite returned to srf: the rejection went
      unhandled, and the INVITE had no response until the auth timer.
    */
    it( "a later INVITE whose user lookup throws is answered 500, and nothing is left unhandled", async function() {
      const unhandled = watchunhandled()

      const { calls, results, invite, final, answering } = phone( {
        "userlookup": async () => { throw new Error( "user database unavailable" ) }
      } )

      invite( 1 )
      const first = await final( 1 )

      const handled = invite( 2, answering( first ) )
      expect( ( await final( 2 ) ).code ).to.equal( 500 )
      await handled
      await new Promise( ( resolve ) => setImmediate( resolve ) )
      unwatchunhandled()

      expect( unhandled ).to.deep.equal( [] )
      expect( results ).to.deep.equal( [] )

      await calls[ 0 ].hangup()
    } )
  } )

  it( "uas.newuac - a From with no realm ends the call at once (SIP-305)", async function() {

    const options = {
      "userlookup": async () => {}
    }

    const srfscenario = new srf.srfscenario( options )

    let failedevent = false
    srfscenario.options.em.on( "call.authed.failed", () => failedevent = true )

    /* the auth promise must not be left for the cleanup in hangup to reject */
    const unhandled = watchunhandled()

    const sent = []
    const { c, error, ms } = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => {
        /* a phone set up with SIP domain "albanyhousemedical" rather than
          "albanyhousemedical.babblevoice.com": auth cannot challenge it */
        call._req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:1014@albanyhousemedical", "host": "albanyhousemedical" } )
        call._res.onsend( ( code ) => sent.push( code ) )

        const started = Date.now()
        try {
          await call.auth()
          resolve( { c: call, error: undefined, ms: Date.now() - started } )
        } catch( e ) {
          resolve( { c: call, error: e, ms: Date.now() - started } )
        }
      } )
      srfscenario.inbound()
    } )

    /* straight away, not after the 5 second auth timer */
    expect( ms ).to.be.below( 1000 )
    expect( error ).to.be.an( "error" )
    expect( error.name ).to.equal( "SipError" )
    expect( error.code ).to.equal( 403 )
    expect( error.message ).to.equal( "Unknown domain" )
    expect( failedevent ).to.be.true

    expect( sent ).to.include( 403 )
    expect( sent ).to.not.include( 407 )

    await c.waitforhangup()
    await new Promise( ( resolve ) => setImmediate( resolve ) )
    unwatchunhandled()

    expect( c.hangup_cause.reason ).to.equal( "FORBIDDEN" )
    expect( c.hangup_cause.src ).to.equal( "us" )
    expect( c.state.destroyed ).to.equal( true )
    expect( c.state.authed ).to.equal( false )
    expect( unhandled ).to.deep.equal( [] )
  } )

  it( "uas.newuac - a stale nonce answered from a From with no realm fails the call at once (SIP-305)", async function() {

    const options = {
      "userlookup": async ( username, realm ) => {
        return {
          "secret": "zanzibar",
          "username": username,
          "realm": realm
        }
      }
    }

    const srfscenario = new srf.srfscenario( options )

    let failedevent = false
    srfscenario.options.em.on( "call.authed.failed", () => failedevent = true )

    /* the auth promise must not be left for the cleanup in hangup to reject */
    const unhandled = watchunhandled()

    const sent = []
    const { c, error, ms } = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => {
        call._req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi.com", "host": "biloxi.com" } )

        let started
        call._res.onsend( ( code, msg ) => {
          sent.push( code )
          if( 1 !== sent.length ) return

          /* The phone answers the 407, but its nonce has been used too often
            (so it is stale) and its From has lost the domain's dots: no new
            challenge can be made, so the call must fail now rather than wait
            for an answer that will not come. */
          let answer = msg.headers[ "Proxy-Authenticate" ]
          answer += ", username=\"bob\", nc=00000001,cnonce=\"0a4f113b\","
          answer += " uri=\"sip:bob@biloxi.com\","
          answer += " response=\"89eb0059246c02b2f6ee02c7961d5ea\""
          srfscenario.req.set( "Proxy-Authorization", answer )
          srfscenario.req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi", "host": "biloxi" } )
          call._auth._maxcnonces = -1

          started = Date.now()
          call._onauth( srfscenario.req, srfscenario.res )
        } )

        try {
          await call.auth()
          resolve( { c: call, error: undefined, ms: Date.now() - started } )
        } catch( e ) {
          resolve( { c: call, error: e, ms: Date.now() - started } )
        }
      } )
      srfscenario.inbound()
    } )

    expect( ms ).to.be.below( 1000 )
    expect( error ).to.be.an( "error" )
    expect( error.name ).to.equal( "SipError" )
    expect( error.code ).to.equal( 403 )
    expect( error.message ).to.equal( "Bad Auth" )
    expect( failedevent ).to.be.true

    /* one challenge, then 403 (from auth 1.3.2, or from the hangup) */
    expect( sent[ 0 ] ).to.equal( 407 )
    expect( sent.slice( 1 ) ).to.include( 403 )
    expect( sent.slice( 1 ) ).to.not.include( 407 )

    await c.waitforhangup()
    await new Promise( ( resolve ) => setImmediate( resolve ) )
    unwatchunhandled()

    expect( c.hangup_cause.reason ).to.equal( "FORBIDDEN" )
    expect( c.hangup_cause.src ).to.equal( "us" )
    expect( c.state.destroyed ).to.equal( true )
    expect( c.state.authed ).to.equal( false )
    expect( unhandled ).to.deep.equal( [] )
  } )

  it( "uas.newuac - caller id set correctly", async function() {

    const srfscenario = new srf.srfscenario( {} )

    let createuacoptions
    srfscenario.oncreateUAC( ( contact, options, /*callbacks*/ ) => {
      createuacoptions = options

    } )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    await call.newuac( options, { "early": ( c ) => c.hangup() } )

    expect( createuacoptions.headers[ "remote-party-id" ] ).to.equal( "\"0000000000\" <sip:0000000000@localhost.localdomain>;party=called;screen=yes" )
    expect( createuacoptions.late ).to.be.true
  } )

  it( "uas.newuac - early callback is called", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    let earlycallbackcalled = false
    const c = await call.newuac( options, { "early": ( /*c*/ ) => earlycallbackcalled = true } )

    c.hangup()

    expect( earlycallbackcalled ).to.be.true
  } )

  it( "uas.newuac - confirmed callback is called", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    let earlycallbackcalled = false
    const c = await call.newuac( options, { "confirm": ( /*c*/ ) => earlycallbackcalled = true } )

    c.hangup()

    expect( earlycallbackcalled ).to.be.true
  } )

  it( "uas.newuac - simple update", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    const c = await call.newuac( options )

    /* mock */
    c.parseallow( { get:() => { return "INVITE, UPDATE, OPTIONS" } } )
    let requestoptions
    c._dialog.on( "request", ( options ) => requestoptions = options )

    await c.update( { "callerid": {
      "name": "Kermit",
      "number": "kermy"
    } } )

    c.hangup()

    expect( requestoptions.method ).to.equal( "UPDATE" )
    expect( requestoptions.body ).to.be.a( "string" )
    expect( requestoptions.headers[ "remote-party-id" ] ).to.equal( "\"Kermit\" <sip:kermy@localhost.localdomain>;party=called;screen=yes" )

  } )

  it( "uas.newuac - simple update - but don't allow as not in allow", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    const c = await call.newuac( options )

    /* mock */
    let requestoptions = false
    c._dialog.on( "request", ( options ) => requestoptions = options )

    const returnedval = await c.update( { "remote": {
      "display": "Kermit",
      "realm": "muppetshow.com",
      "username": "kermy"
    } } )

    c.hangup()

    expect( returnedval ).to.be.false
    expect( requestoptions ).to.be.false
  } )

  it( "Test listen and emit event on call object", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    const c = await call.newuac( options )

    let eventfired = false
    c.on( "somerandomevent", ( ob ) => {
      if( "hello" === ob.vars.xinfo ) eventfired = true
    } )

    c.vars.xinfo = "hello"
    c.emit( "somerandomevent" )
    c.hangup()

    expect( eventfired ).to.be.true

  } )

  it( "Test listen and emit event on and removealllisteners call object", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    const c = await call.newuac( options )

    let eventfired = 0
    c.on( "somerandomevent", ( ob ) => {
      if( "hello" === ob.vars.xinfo ) eventfired++
    } )

    c.vars.xinfo = "hello"
    c.emit( "somerandomevent" )
    c.removealllisteners( "somerandomevent" )
    c.emit( "somerandomevent" )

    c.hangup()

    expect( eventfired ).to.be.equal( 1 )

  } )

  it( "Test listen and emit event on and removealllisteners (none specified) call object", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    const c = await call.newuac( options )

    let eventfired = 0
    c.on( "somerandomevent", ( ob ) => {
      if( "hello" === ob.vars.xinfo ) eventfired++
    } )

    c.vars.xinfo = "hello"
    c.emit( "somerandomevent" )
    c.removealllisteners()
    c.emit( "somerandomevent" )

    c.hangup()

    expect( eventfired ).to.be.equal( 1 )

  } )

  it( "Test listen and emit event on and off call object", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    const c = await call.newuac( options )

    let eventfired = 0

    const ourcb = ( ob ) => {
      if( "hello" === ob.vars.xinfo ) eventfired++
    }
    c.on( "somerandomevent", ourcb )

    c.vars.xinfo = "hello"
    c.emit( "somerandomevent" )
    c.off( "somerandomevent", ourcb )
    c.emit( "somerandomevent" )

    c.hangup()

    expect( eventfired ).to.be.equal( 1 )

  } )

  it( "Test listen and emit event once call object", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    const c = await call.newuac( options )

    let eventfired = 0
    c.once( "somerandomevent", ( ob ) => {
      if( "hello" === ob.vars.xinfo ) eventfired++
    } )

    c.vars.xinfo = "hello"
    c.emit( "somerandomevent" )
    c.emit( "somerandomevent" )
    c.hangup()

    expect( eventfired ).to.be.equal( 1 )

  } )

  it( "Test listen and emit call.pick on call object", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    const c = await call.newuac( options )

    let eventfired = false
    c.on( "call.pick", ( /*callobject*/ ) => {
      eventfired = true
    } )

    c.pick()
    c.hangup()

    expect( eventfired ).to.be.true

  } )

  it( "Create a call and mock rtpengine and ensure we receive events", async function() {
    new srf.srfscenario( {} )
    const rtpserver = await callmanager.projectrtp.proxy.listen()

    const connection = net.createConnection( 9002, "127.0.0.1" )
      .on( "error", ( e ) => {
        console.error( e )
      } )

    connection.on( "connect", () => {
      /* announce our node */
      connection.write( projectrtpmessage.createmessage( {"status":{"channel":{"available":5000,"current":0},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) )
    } )

    const messagestate = projectrtpmessage.newstate()
    let msgid
    connection.on( "data", ( data ) => {
      projectrtpmessage.parsemessage( messagestate, data, ( msg ) => {
        if( "open" === msg.channel ) {
          msgid = msg.id
          setTimeout( () => connection.write( projectrtpmessage.createmessage( {"local":{"port":10008,"dtls":{"fingerprint":"Some fingerprint","enabled":false},"address":"192.168.0.141"},"id": msg.id, "uuid":"6d8ba7bb-44b9-4989-9aaf-5d938b496c49","action":"open","status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) ), 2 )
        } else if( "close" == msg.channel ) {
          connection.write( projectrtpmessage.createmessage( {"id": msgid,"uuid":"6d8ba7bb-44b9-4989-9aaf-5d938b496c49","action":"record","file":"/tmp/voicemail/recording/03039cdb-1949-407d-91d6-15ba6894955c.wav","event":"finished.channelclosed","filesize":160684,"emailed":true,"transcription":"test recording for voicemail","status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) )
          connection.write( projectrtpmessage.createmessage( {"id": msgid,"uuid":"6d8ba7bb-44b9-4989-9aaf-5d938b496c49","action":"close","reason":"requested","stats":{"in":{"mos":4.5,"count":586,"dropped":0,"skip":0},"out":{"count":303,"skip":0},"tick":{"meanus":124,"maxus":508,"count":597}},"status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) )
        }
      } )
    } )

    /* ensure we are connected */
    await new Promise( ( resolve ) => setTimeout( () => resolve(), 100 ) )

    /* this flow mimicks the flow associated with a voicemail being left */
    const c = await call.newuac( {
      "contact": "ourcontactstring"
    } )

    setTimeout( () => connection.write( projectrtpmessage.createmessage( {"id": msgid,"uuid":"6d8ba7bb-44b9-4989-9aaf-5d938b496c49","action":"play","event":"start","reason":"new","status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) ), 1 )
    setTimeout( () => connection.write( projectrtpmessage.createmessage( {"id": msgid,"uuid":"6d8ba7bb-44b9-4989-9aaf-5d938b496c49","action":"play","event":"end","reason":"completed","status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) ), 10 )
    c.channels.audio.play( { "files": [ { "wav": "/voicemail/greeting.wav", "alt": "greeting" } ] } )
    const playgreetendev = await c.waitforanyevent( { "action": "play", "event": "end" } )

    setTimeout( () => connection.write( projectrtpmessage.createmessage( {"id": msgid,"uuid":"6d8ba7bb-44b9-4989-9aaf-5d938b496c49","action":"play","event":"start","reason":"new","status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) ) )
    setTimeout( () => connection.write( projectrtpmessage.createmessage( {"id": msgid,"uuid":"6d8ba7bb-44b9-4989-9aaf-5d938b496c49","action":"play","event":"end","reason":"completed","status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) ) )
    c.channels.audio.play( { "files": [ { "wav": "/voicemail/boing.wav", "alt": "" } ] } )
    const playendev = await c.waitforanyevent( { "action": "play", "event": "end" } )

    setTimeout( () => connection.write( projectrtpmessage.createmessage( {"id": msgid,"uuid":"6d8ba7bb-44b9-4989-9aaf-5d938b496c49","action":"record","file":"/tmp/voicemail/recording/03039cdb-1949-407d-91d6-15ba6894955c.wav","event":"recording","status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) ), 5 )
    setTimeout( () => connection.write( projectrtpmessage.createmessage( {"id": msgid,"uuid":"6d8ba7bb-44b9-4989-9aaf-5d938b496c49","action":"record","file":"/tmp/voicemail/recording/03039cdb-1949-407d-91d6-15ba6894955c.wav","event":"finished","event":"finished.channelclosed", "transcription": "test recording for voicemail", "emailed": true, "filesize": 160684, "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d5c94"}} ) ), 10 )
    
    c.channels.audio.record( {
      "file": "/voicemail/jhjhjgjhgjg.wav",
      "maxduration": 120 * 1000,
      "numchannels": 1,
      "email": {
        "to": "test@example.com",
        "foruser": "1000",
        "from": "012345789"
      },
      "transcribe": true
    } )

    /* hangup from client. Keep hold of the hangup so we can wait for it: the
       record "finished" event above is injected at 10mS, BEFORE this 50mS
       hangup, so without awaiting it we tore the mock node down first and the
       hangup's channel close was written into a dead socket - leaving a 60S
       close timer holding the mocha process open after the suite finished. */
    const hungup = new Promise( ( resolve ) => {
      setTimeout( () => resolve( c._onhangup( "wire" ) ), 50 )
    } )

    const recordfinishev = await c.waitforanyevent( { "action": "record", "event": /finished.*|\*/ }, 10000 )
    await hungup

    connection.destroy()
    await rtpserver.destroy()

    expect( playgreetendev.action ).to.equal( "play" )
    expect( playgreetendev.event ).to.equal( "end" )
    expect( playgreetendev.reason ).to.equal( "completed" )

    expect( playendev.action ).to.equal( "play" )
    expect( playendev.event ).to.equal( "end" )
    expect( playendev.reason ).to.equal( "completed" )

    expect( recordfinishev.action ).to.equal( "record" )
    expect( recordfinishev.event ).to.equal( "finished.channelclosed" )
    expect( recordfinishev.transcription ).to.equal( "test recording for voicemail" )
    expect( recordfinishev.emailed ).to.be.true
    expect( recordfinishev.filesize ).to.equal( 160684 )

  } )

  it( "set get moh", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "late": true
    }

    const c = await call.newuac( options )

    const s = {
      "loop": true,
      "files": [
        { "wav": "some.wav" }
      ]
    }

    /* no default configured */
    expect( c.moh ).to.be.undefined
    c.moh = s

    expect( c._moh.loop ).to.equal( true )
    expect( c.moh.loop ).to.equal( true )

    c._onhangup( "wire" )

  } )

  it( "overide caller id name", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "callerid": {
        "name": "Hello"
      }
    }

    const c = await call.newuac( options )

    /* no default configured */
    expect( c.options.headers[ "remote-party-id" ] ).to.equal( "\"Hello\" <sip:0000000000@localhost.localdomain>;party=called;screen=yes" )

    c._onhangup( "wire" )

  } )


  it( "overide caller id number", async function() {
    new srf.srfscenario( {} )

    const options = {
      "contact": "ourcontactstring",
      "callerid": {
        "number": "012345789"
      }
    }

    const c = await call.newuac( options )


    /* no default configured */
    expect( c.options.headers[ "remote-party-id" ] ).to.equal( "\"012345789\" <sip:012345789@localhost.localdomain>;party=called;screen=yes" )

    c._onhangup( "wire" )

  } )
} )
