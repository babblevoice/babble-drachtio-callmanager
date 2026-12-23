
const expect = require( "chai" ).expect
const srf = require( "../mock/srf.js" )
const projectrtp = require( "@babblevoice/projectrtp" ).projectrtp

/* These DO NOT form part of our interface */
const clearcallmanager = require( "../../lib/callmanager.js" )._clear


describe( "call sdp generation", function() {
  it( "uas.newuac - check sdp", async function() {

    /* We are presented with sdp contained in the mock srf file */
    const srfscenario = new srf.srfscenario()

    const localsdp = []
    srfscenario.oncreateUAS( ( req, res, options ) => {
      localsdp.push( options.localSdp )
      return new srf.dialog()
    } )

    let callnumber = 0
    const callcount = 6
    const codecsselected = []
    await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => {
        await call.answer()

        codecsselected.push( call.sdp.remote.selected.name )
        callnumber++

        call.hangup()

        if( callcount == callnumber ) resolve()
      } )

      for( let i = 0; i < callcount; i++ ) {
        srfscenario.inbound()
      }
    } )

    expect( codecsselected[ 0 ] ).to.equal( "g722" )
    expect( codecsselected[ 1 ] ).to.equal( "pcma" )
    expect( codecsselected[ 2 ] ).to.equal( "pcmu" )
    expect( codecsselected[ 3 ] ).to.equal( "ilbc" )
    expect( codecsselected[ 4 ] ).to.equal( "g722" )
    expect( codecsselected[ 5 ] ).to.equal( "ilbc" )

    expect( localsdp[ 0 ] ).to.include( "RTP/AVP 9 101" ) /* g722 and dtmf */
    expect( localsdp[ 1 ] ).to.include( "RTP/AVP 8 101" ) /* pcma and dtmf */
    expect( localsdp[ 2 ] ).to.include( "RTP/AVP 0 101" ) /* pcmu and dtmf */
    expect( localsdp[ 3 ] ).to.include( "RTP/AVP 97 101" ) /* ilbc and dtmf */
    expect( localsdp[ 4 ] ).to.include( "RTP/AVP 9 101" ) /* g722 and dtmf */
    expect( localsdp[ 5 ] ).to.include( "RTP/AVP 97 101" ) /* ilbc and dtmf */
  } )

} )

describe( "call reinvite sdp", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  const pcmaoffer = `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.141
t=0 0
m=audio 20000 RTP/AVP 8 101
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=sendrecv`.replace( /(\r\n|\n|\r)/gm, "\r\n" )

  /**
   * The far end's answer to our re-INVITE, from a new port.
   * @param { string } pts the payload types in the m= line
   * @param { string } [ rtpmaps ] a= lines, each ending in a newline
   * @returns { string }
   */
  function answer( pts, rtpmaps = "" ) {
    return `v=0
o=- 1608235282228 1 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.142
t=0 0
m=audio 30000 RTP/AVP ${pts}
${rtpmaps}a=sendrecv`.replace( /(\r\n|\n|\r)/gm, "\r\n" )
  }

  /**
   * Answers an inbound pcma call, then re-INVITEs it with the far end
   * returning response (or throwing it, if it is an Error).
   * @param { object } response
   * @returns { Promise< { c: object, before: object } > } the call and its remote SDP before the re-INVITE
   */
  async function reinvitewith( response ) {
    const srfscenario = new srf.srfscenario()
    srfscenario.oncreateUAS( () => new srf.dialog() )

    const inboundreq = new srf.req( new srf.options() )
    inboundreq.msg.body = pcmaoffer

    return new Promise( ( resolve, reject ) => {
      srfscenario.oncall( async ( c ) => {
        try {
          await c.answer()
          const before = c.sdp.remote

          c._dialog.request = async () => {
            if( response instanceof Error ) throw response
            return response
          }
          await c.reinvite()

          resolve( { c, before } )
        } catch( e ) {
          reject( e )
        }
      } )

      srfscenario.inbound( inboundreq )
    } )
  }

  it( "keeps the codec in use when the answer still has it", async function() {
    const { c, before } = await reinvitewith( { msg: { status: 200, body: answer( "9 8 101", "a=rtpmap:101 telephone-event/8000\n" ) } } )

    expect( before.selected.name ).to.equal( "pcma" )
    expect( c.sdp.remote ).to.not.equal( before )
    expect( c.sdp.remote.getmedia().port ).to.equal( 30000 )
    /* g722 comes first in our codecs, but the channel is on pcma */
    expect( c.sdp.remote.selected.name ).to.equal( "pcma" )
    expect( c.sdp.remote.selected.pt ).to.equal( 8 )

    await c.hangup()
  } )

  it( "selects from our codecs when the answer drops the codec in use", async function() {
    /* G729 first, which we don't support */
    const { c } = await reinvitewith( { msg: { status: 200, body: answer( "18 9 101", "a=rtpmap:18 G729/8000\na=rtpmap:101 telephone-event/8000\n" ) } } )

    expect( c.sdp.remote.selected.name ).to.equal( "g722" )
    expect( c.sdp.remote.selected.pt ).to.equal( 9 )

    await c.hangup()
  } )

  it( "selects nothing when the answer has none of our codecs", async function() {
    const { c, before } = await reinvitewith( { msg: { status: 200, body: answer( "18", "a=rtpmap:18 G729/8000\n" ) } } )

    expect( c.sdp.remote ).to.not.equal( before )
    expect( c.sdp.remote.selected ).to.be.undefined

    await c.hangup()
  } )

  it( "leaves the remote sdp alone when the re-INVITE fails", async function() {
    /* a body on a failure is not an answer */
    const { c, before } = await reinvitewith( { msg: { status: 488, body: answer( "9" ) } } )

    expect( c.sdp.remote ).to.equal( before )
    expect( c.sdp.remote.selected.name ).to.equal( "pcma" )

    await c.hangup()
  } )

  it( "leaves the remote sdp alone when the re-INVITE request throws", async function() {
    const { c, before } = await reinvitewith( new Error( "no response" ) )

    expect( c.sdp.remote ).to.equal( before )
    expect( c.sdp.remote.selected.name ).to.equal( "pcma" )

    await c.hangup()
  } )

} )

describe( "call remote target from ICE candidates", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  /* a WebRTC offer whose m-line has only the candidates given */
  const webrtcoffer = ( candidates ) => `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.141
t=0 0
m=audio 20000 UDP/TLS/RTP/SAVPF 8 101
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=ice-ufrag:K8PO
a=ice-pwd:3RU9dMh3eDbYsfJIyQ4ki5va
a=fingerprint:sha-256 73:D5:EC:C0:BF:A7:CA:42:1B:DE:B6:EA:CE:B9:D0:32:38:65:50:4A:27:BF:58:9A:DF:24:B2:10:53:58:88:B9
a=setup:actpass
a=rtcp-mux
${candidates}
a=sendrecv`.replace( /(\r\n|\n|\r)/gm, "\r\n" )

  /**
   * Answers an inbound call with the offer given and returns the remote its
   * channel was pointed at, the call's uuid and what it logged to stderr.
   * @param { string } offer
   * @returns { Promise< { remote: object, uuid: string, errors: Array< string > } > }
   */
  async function answerinto( offer ) {
    const originalopen = projectrtp.openchannel
    const originalerror = console.error
    const opened = []
    const errors = []
    let uuid
    projectrtp.openchannel = async function( params, cb ) {
      opened.push( params )
      return originalopen.call( this, params, cb )
    }
    console.error = ( ...args ) => {
      errors.push( args.map( String ).join( " " ) )
    }

    try {
      const srfscenario = new srf.srfscenario()
      srfscenario.oncreateUAS( () => new srf.dialog() )

      const inboundreq = new srf.req( new srf.options() )
      inboundreq.msg.body = offer

      await new Promise( ( resolve, reject ) => {
        srfscenario.oncall( async ( c ) => {
          try {
            uuid = c.uuid
            await c.answer()
            await c.hangup()
            resolve()
          } catch( e ) {
            reject( e )
          }
        } )

        srfscenario.inbound( inboundreq )
      } )
    } finally {
      // eslint-disable-next-line require-atomic-updates
      projectrtp.openchannel = originalopen
      // eslint-disable-next-line require-atomic-updates
      console.error = originalerror
    }

    return { remote: opened.find( ( params ) => params && params.remote ).remote, uuid, errors }
  }

  /* the line #targetcandidate logs when it has no candidate left to use */
  const allipv6line = ( errors ) => errors.filter( ( e ) => e.includes( "every ICE candidate" ) )

  it( "an offer whose candidates are all IPv6 is answered rather than throwing", async function() {
    const { remote, uuid, errors } = await answerinto( webrtcoffer(
      "a=candidate:1 1 udp 2122260223 2001:db8::1 40000 typ host\n" +
      "a=candidate:2 1 udp 2122260222 2001:db8::2 40002 typ srflx" ) )

    /* no candidate we may use: the channel is opened on the target the sdp
       gave and the call setup carries on. sdp's getaudio() takes the offer's
       last candidate that isn't a .local name, IPv6 or not, so that is it */
    expect( remote.address ).to.equal( "2001:db8::2" )
    expect( remote.port ).to.equal( 40002 )

    /* and it is logged once, naming the call and the address used */
    const logged = allipv6line( errors )
    expect( logged ).to.have.lengthOf( 1 )
    expect( logged[ 0 ] ).to.include( "call " + uuid + ":" )
    expect( logged[ 0 ] ).to.include( "far end's audio SDP is IPv6" )
    expect( logged[ 0 ] ).to.include( "\"2001:db8::2\"" )
  } )

  it( "an offer with a usable candidate beside an IPv6 one is targeted at the usable one", async function() {
    const { remote, errors } = await answerinto( webrtcoffer(
      "a=candidate:1 1 udp 2122260223 2001:db8::1 40000 typ host\n" +
      "a=candidate:2 1 udp 2122260222 127.0.0.2 40002 typ host" ) )

    expect( remote.address ).to.equal( "127.0.0.2" )
    expect( remote.port ).to.equal( 40002 )
    expect( allipv6line( errors ) ).to.be.empty
  } )

} )
