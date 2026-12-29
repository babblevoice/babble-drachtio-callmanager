/*
The far end's media address (RTP-43). projectrtp takes an IP address only for a
channel's remote: from the RTP-43 release openchannel rejects any other, and
remote() throws. So callmanager resolves a hostname in the far end's SDP
before projectrtp sees it, reads a media-level c= line before the session's,
and ends a call cleanly when projectrtp refuses a remote all the same.

The projectrtp these tests run on may predate RTP-43, so they apply its rule
themselves: every openchannel and remote() call.js makes is recorded, and one
whose address is not an IP address is refused as projectrtp would refuse it.

The projectrtp root hooks (run/shutdown) live in test/interface/call.js.
*/

const expect = require( "chai" ).expect
const dns = require( "node:dns" )
const net = require( "net" )
const srf = require( "../mock/srf.js" )
const sdpgen = require( "../../lib/sdp.js" )

/* These DO NOT form part of our interface */
const clearcallmanager = require( "../../lib/callmanager.js" )._clear
const callstore = require( "../../lib/store.js" )
const projectrtp = require( "@babblevoice/projectrtp" ).projectrtp

/**
 * projectrtp's rule since RTP-43 (lib/remoteaddress.js there): a remote's
 * address is absent, or an IP address with no zone.
 * @param { any } address
 * @returns { boolean }
 */
function projectrtptakes( address ) {
  if( undefined === address || null === address ) return true
  return "string" === typeof address && 0 !== net.isIP( address ) && !address.includes( "%" )
}

/**
 * An SDP from the far end: audio, and video when asked, each m-line with its
 * own c= line when given one.
 * @param { object } [ o ]
 * @param { string } [ o.session ] - the session-level c= address, none if null
 * @param { string } [ o.audio ] - the audio m-line's own c= address
 * @param { boolean } [ o.video ] - add a VP8 video m-line
 * @param { string } [ o.videoaddress ] - the video m-line's own c= address
 * @param { number } [ o.videopt ]
 * @returns { string }
 */
function farendsdp( o = {} ) {
  const session = ( undefined === o.session )? "192.168.0.141": o.session
  const lines = [
    "v=0",
    "o=- 1608235282228 0 IN IP4 127.0.0.1",
    "s=-"
  ]
  if( session ) lines.push( "c=IN IP4 " + session )
  lines.push( "t=0 0" )
  lines.push( "m=audio 20000 RTP/AVP 8 101" )
  if( o.audio ) lines.push( "c=IN IP4 " + o.audio )
  lines.push( "a=rtpmap:8 PCMA/8000",
    "a=rtpmap:101 telephone-event/8000",
    "a=fmtp:101 0-16",
    "a=sendrecv" )
  if( o.video ) {
    const pt = o.videopt || 96
    lines.push( "m=video 20002 RTP/AVP " + pt )
    if( o.videoaddress ) lines.push( "c=IN IP4 " + o.videoaddress )
    lines.push( "a=rtpmap:" + pt + " VP8/90000", "a=sendrecv" )
  }
  return lines.join( "\r\n" ) + "\r\n"
}

/**
 * The port of an SDP's video m-line, or undefined when it has none.
 * @param { string } sdp
 * @returns { number | undefined }
 */
function videoport( sdp ) {
  const m = /^m=video (\d+) /m.exec( sdp )
  return m? Number( m[ 1 ] ): undefined
}

/**
 * A DNS failure as dns.lookup gives one.
 * @param { string } host
 * @returns { Error }
 */
function notfound( host ) {
  return Object.assign( new Error( "getaddrinfo ENOTFOUND " + host ), { "code": "ENOTFOUND", "hostname": host } )
}

describe( "call remote address (RTP-43)", function() {

  /* every channel def call.js asked projectrtp to open, refused or not */
  let opens = []
  /* every remote() call.js made: { chan, remote } */
  let remotes = []
  /* every dns.lookup call.js made: { host, options } */
  let lookups = []
  /* ( chan, remote ) => true has projectrtp refuse that remote() */
  let refuseremote = () => false
  /* the relay (video) legs opened */
  let relaylegs = new WeakSet()
  /* console.error lines */
  let errors = []

  const originalopen = projectrtp.openchannel
  const originallookup = dns.lookup
  const originalerror = console.error
  let channelproto, originalremote

  before( async function() {
    const probe = await originalopen.call( projectrtp, { "relay": true } )
    channelproto = Object.getPrototypeOf( probe )
    probe.close()

    projectrtp.openchannel = async function( params, cb ) {
      opens.push( params )
      if( params && params.remote && !projectrtptakes( params.remote.address ) )
        throw Object.assign( new Error( "remote address is not an IP address" ), { "code": "InvalidArg" } )
      const chan = await originalopen.call( this, params, cb )
      if( params && params.relay ) relaylegs.add( chan )
      return chan
    }

    originalremote = channelproto.remote
    channelproto.remote = function( remote ) {
      remotes.push( { "chan": this, remote } )
      if( refuseremote( this, remote ) || !projectrtptakes( remote && remote.address ) )
        throw Object.assign( new Error( "remote address is not an IP address" ), { "code": "InvalidArg" } )
      return originalremote.call( this, remote )
    }
  } )

  after( function() {
    channelproto.remote = originalremote
    projectrtp.openchannel = originalopen
  } )

  beforeEach( function() {
    opens = []
    remotes = []
    lookups = []
    errors = []
    refuseremote = () => false
    relaylegs = new WeakSet()
    clearcallmanager()

    /* the real lookup, recorded */
    dns.lookup = function( host, options, cb ) {
      lookups.push( { host, options } )
      return originallookup.call( this, host, options, cb )
    }
    console.error = ( ...args ) => {
      errors.push( args.map( String ).join( " " ) )
    }
  } )

  afterEach( function() {
    console.error = originalerror
    dns.lookup = originallookup
    clearcallmanager()
  } )

  /**
   * Answer lookups of the given hosts from a table: a host mapped to a string
   * resolves to it, to null fails ENOTFOUND, to "never" never answers.
   * @param { object } table
   */
  function fakedns( table ) {
    dns.lookup = function( host, options, cb ) {
      lookups.push( { host, options } )
      const answer = table[ host ]
      if( "never" === answer ) return
      setImmediate( () => {
        if( "string" === typeof answer ) cb( null, answer, 4 )
        else cb( notfound( host ) )
      } )
    }
  }

  /**
   * An inbound call offering body. Records the SIP responses sent to it and
   * the SDP it is answered with.
   * @param { string } body
   * @param { object } [ options ] - callmanager options
   */
  async function inbound( body, options = {} ) {
    const srfscenario = new srf.srfscenario( options )
    const answers = []
    srfscenario.oncreateUAS( ( req, res, o ) => {
      answers.push( o.localSdp )
      return new srf.dialog()
    } )

    const req = new srf.req( new srf.options() )
    req.msg.body = body

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( nc ) => { resolve( nc ) } )
      srfscenario.inbound( req )
    } )

    const responses = []
    srfscenario.res.onsend( ( code ) => responses.push( code ) )
    return { c, answers, responses, srfscenario }
  }

  async function nocallsleft() {
    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0
    } )
  }

  const audioopens = () => opens.filter( ( p ) => p && !p.relay )
  const relayopens = () => opens.filter( ( p ) => p && p.relay )

  describe( "a hostname in the far end's SDP", function() {

    it( "is resolved to its IPv4 address before the channel opens", async function() {
      const { c, answers } = await inbound( farendsdp( { "session": "localhost" } ) )

      await c.answer()

      expect( answers ).to.have.length( 1 )
      expect( audioopens() ).to.have.length( 1 )
      expect( audioopens()[ 0 ].remote.address ).to.equal( "127.0.0.1" )
      expect( audioopens()[ 0 ].remote.port ).to.equal( 20000 )
      expect( lookups.map( ( l ) => l.host ) ).to.deep.equal( [ "localhost" ] )
      expect( lookups[ 0 ].options ).to.deep.include( { "family": 4 } )

      await c.hangup()
      await nocallsleft()
    } )

    it( "in the callee's answer is resolved before its channel is pointed at it, and the caller is answered", async function() {
      const { c: caller, srfscenario } = await inbound( farendsdp() )

      srfscenario.oncreateUAC( () => {
        const req = new srf.req()
        req.msg.body = farendsdp( { "session": "localhost" } )
        return new srf.dialog( req )
      } )

      const callee = await caller.newuac( { "contact": "1000@dummy" } )

      expect( remotes ).to.have.length( 1 )
      expect( remotes[ 0 ].chan ).to.equal( callee.channels.audio )
      expect( remotes[ 0 ].remote.address ).to.equal( "127.0.0.1" )
      expect( callee.hangup_cause ).to.be.undefined
      expect( caller.established ).to.be.true

      await callee.hangup()
      await caller.hangup()
      await nocallsleft()
    } )

    it( "an IP address is never looked up", async function() {
      const { c, answers } = await inbound( farendsdp( { "session": "192.168.0.141" } ) )

      await c.answer()

      expect( answers ).to.have.length( 1 )
      expect( audioopens()[ 0 ].remote.address ).to.equal( "192.168.0.141" )
      expect( lookups ).to.deep.equal( [] )

      await c.hangup()
      await nocallsleft()
    } )

    it( "that does not resolve ends the call 488 INCOMPATIBLE_DESTINATION, naming the address, and opens no channel", async function() {
      fakedns( { "nohost.invalid": null } )
      const { c, answers, responses } = await inbound( farendsdp( { "session": "nohost.invalid" } ) )

      await c.answer()

      expect( answers ).to.have.length( 0 )
      expect( responses ).to.deep.equal( [ 488 ] )
      expect( c.hangup_cause && c.hangup_cause.reason ).to.equal( "INCOMPATIBLE_DESTINATION" )
      expect( opens ).to.deep.equal( [] )
      expect( errors.some( ( e ) => e.includes( "\"nohost.invalid\"" ) && e.includes( "ENOTFOUND" ) ) ).to.be.true

      await nocallsleft()
    } )

    it( "whose lookup never answers is given up after dnstimeout", async function() {
      fakedns( { "slow.invalid": "never" } )
      const { c, responses } = await inbound( farendsdp( { "session": "slow.invalid" } ), { "dnstimeout": 50 } )

      const started = Date.now()
      await c.answer()

      expect( Date.now() - started ).to.be.below( 1000 )
      expect( responses ).to.deep.equal( [ 488 ] )
      expect( c.hangup_cause && c.hangup_cause.reason ).to.equal( "INCOMPATIBLE_DESTINATION" )
      expect( opens ).to.deep.equal( [] )
      expect( errors.some( ( e ) => e.includes( "\"slow.invalid\"" ) && e.includes( "no answer in 50 ms" ) ) ).to.be.true

      await nocallsleft()
    } )

    it( "in the video m-line's c= that does not resolve: the call is answered audio-only", async function() {
      fakedns( { "novideo.invalid": null } )
      const { c, answers } = await inbound( farendsdp( {
        "session": "127.0.0.1", "video": true, "videoaddress": "novideo.invalid" } ) )

      await c.answer( { "video": true } )

      expect( answers ).to.have.length( 1 )
      expect( c.established ).to.be.true
      expect( videoport( answers[ 0 ] ) ).to.equal( 0 )
      expect( c.channels.video ).to.be.undefined
      /* never handed to projectrtp */
      expect( relayopens() ).to.deep.equal( [] )
      expect( audioopens()[ 0 ].remote.address ).to.equal( "127.0.0.1" )

      await c.hangup()
      await nocallsleft()
    } )
  } )

  describe( "a media-level c= line", function() {

    it( "is where the audio channel points, not the session's c=", async function() {
      const { c, answers } = await inbound( farendsdp( { "session": "192.168.0.141", "audio": "127.0.0.2" } ) )

      await c.answer()

      expect( answers ).to.have.length( 1 )
      expect( audioopens()[ 0 ].remote.address ).to.equal( "127.0.0.2" )

      await c.hangup()
      await nocallsleft()
    } )

    it( "is where the video relay leg points, and the audio keeps the session's", async function() {
      const { c, answers } = await inbound( farendsdp( {
        "session": "127.0.0.1", "video": true, "videoaddress": "127.0.0.3" } ) )

      await c.answer( { "video": true } )

      expect( answers ).to.have.length( 1 )
      expect( videoport( answers[ 0 ] ) ).to.be.above( 0 )
      expect( relayopens() ).to.have.length( 1 )
      expect( relayopens()[ 0 ].remote.address ).to.equal( "127.0.0.3" )
      expect( audioopens()[ 0 ].remote.address ).to.equal( "127.0.0.1" )

      await c.hangup()
      await nocallsleft()
    } )

    it( "sdp: getaudio and getvideo read each m-line's own c=, then the session's, then o=", function() {
      const both = sdpgen.create( farendsdp( {
        "session": "192.168.0.141", "audio": "10.0.0.1", "video": true, "videoaddress": "10.0.0.2" } ) )
      expect( both.getaudio().address ).to.equal( "10.0.0.1" )
      expect( both.getvideo().address ).to.equal( "10.0.0.2" )

      const session = sdpgen.create( farendsdp( { "session": "192.168.0.141", "video": true } ) )
      expect( session.getaudio().address ).to.equal( "192.168.0.141" )
      expect( session.getvideo().address ).to.equal( "192.168.0.141" )

      /* no c= anywhere breaks RFC 4566, but o= is what was read before */
      const origin = sdpgen.create( farendsdp( { "session": null, "video": true } ) )
      expect( origin.getaudio().address ).to.equal( "127.0.0.1" )
      expect( origin.getvideo().address ).to.equal( "127.0.0.1" )
    } )
  } )

  describe( "projectrtp refusing remote()", function() {

    it( "on answering after early media ends the call 488 INCOMPATIBLE_DESTINATION, and answer() resolves", async function() {
      const { c, answers, responses } = await inbound( farendsdp() )

      await c.answer( { "early": true } )
      expect( c.channels.audio ).to.be.an( "object" )

      refuseremote = () => true
      await c.answer()

      expect( answers ).to.have.length( 0 )
      expect( responses ).to.deep.equal( [ 488 ] )
      expect( c.hangup_cause && c.hangup_cause.reason ).to.equal( "INCOMPATIBLE_DESTINATION" )
      expect( remotes ).to.have.length( 1 )
      expect( errors.some( ( e ) => e.includes( "projectrtp refused the far end's audio address" ) ) ).to.be.true

      await nocallsleft()
    } )

    it( "on the callee's answer hangs the callee up INCOMPATIBLE_DESTINATION and leaves the caller unanswered", async function() {
      const { c: caller, srfscenario } = await inbound( farendsdp() )

      srfscenario.oncreateUAC( () => {
        const req = new srf.req()
        req.msg.body = farendsdp( { "session": "127.0.0.5" } )
        return new srf.dialog( req )
      } )

      refuseremote = () => true
      const callee = await caller.newuac( { "contact": "1000@dummy" } )

      expect( remotes ).to.have.length( 1 )
      expect( remotes[ 0 ].remote.address ).to.equal( "127.0.0.5" )
      expect( callee.hangup_cause && callee.hangup_cause.reason ).to.equal( "INCOMPATIBLE_DESTINATION" )
      expect( caller.established ).to.be.false
      expect( caller.destroyed ).to.be.false

      await caller.hangup()
      await nocallsleft()
    } )

    it( "on the callee's answer's video drops the callee's video leg; the call goes on audio-only", async function() {
      const { c: caller, srfscenario } = await inbound( farendsdp( { "session": "127.0.0.1", "video": true } ) )

      srfscenario.oncreateUAC( ( contact, options ) => {
        /* answer our video offer with the VP8 payload type it offered */
        const pt = Number( /^a=rtpmap:(\d+) VP8\/90000/m.exec( options.localSdp )[ 1 ] )
        const req = new srf.req()
        req.msg.body = farendsdp( { "session": "127.0.0.6", "video": true, "videopt": pt } )
        return new srf.dialog( req )
      } )

      refuseremote = ( chan ) => relaylegs.has( chan )
      const callee = await caller.newuac( { "contact": "1000@dummy", "video": true } )

      expect( remotes.filter( ( r ) => relaylegs.has( r.chan ) ) ).to.have.length( 1 )
      expect( callee.channels.video ).to.be.undefined
      expect( callee.destroyed ).to.be.false
      expect( callee.hangup_cause ).to.be.undefined
      expect( caller.established ).to.be.true
      expect( errors.some( ( e ) => e.includes( "projectrtp refused the far end's video address" ) ) ).to.be.true

      await callee.hangup()
      await caller.hangup()
      await nocallsleft()
    } )
  } )
} )
