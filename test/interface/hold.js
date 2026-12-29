
const expect = require( "chai" ).expect
const callmanager = require( "../../index.js" )
const call = require( "../../lib/call.js" )
const srf = require( "../mock/srf.js" )
const projectrtp = require( "@babblevoice/projectrtp" ).projectrtp

/* These DO NOT form part of our interface */
const clearcallmanager = require( "../../lib/callmanager.js" )._clear
const callstore = require( "../../lib/store.js" )

describe( "hold", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  beforeEach( function() {
    clearcallmanager()
  } )

  it( "place call on hold - inactive", async function() {
    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    let eventreceived = false
    call.on( "call.hold", ( anotherreftocall ) => {
      eventreceived = true
    } )

    await call.answer()

    const req = new srf.req( new srf.options() )
    const res = new srf.res()

    let sipcodesent, msgsent
    res.onsend( ( sipcode, msg ) => {
      sipcodesent = sipcode
      msgsent = msg
    } )

    req.msg.body = `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.141
t=0 0
m=audio 20000 RTP/AVP 97 101
a=rtpmap:97 ilbc/8000
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=fmtp:97 mode=20
a=inactive`.replace(/(\r\n|\n|\r)/gm, "\r\n")

    call._dialog.callbacks.modify( req, res )

    await call.hangup()

    expect( eventreceived ).to.be.true
    expect( sipcodesent ).to.equal( 200 )
    expect( msgsent.headers.Subject ).to.equal( "Call on hold" )
    expect( msgsent.body ).to.include( "a=inactive" )
  } )

  it( "place call off hold - inactive", async function() {
    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    let eventreceived = false
    call.on( "call.unhold", ( anotherreftocall ) => {
      eventreceived = true
    } )

    await call.answer()

    const req = new srf.req( new srf.options() )
    const res = new srf.res()

    req.msg.body = `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.141
t=0 0
m=audio 20000 RTP/AVP 97 101
a=rtpmap:97 ilbc/8000
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=fmtp:97 mode=20
a=inactive`.replace(/(\r\n|\n|\r)/gm, "\r\n")

    call._dialog.callbacks.modify( req, res )

    let sipcodesent, msgsent
    res.onsend( ( sipcode, msg ) => {
      sipcodesent = sipcode
      msgsent = msg
    } )

    req.msg.body = `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.141
t=0 0
m=audio 20000 RTP/AVP 97 101
a=rtpmap:97 ilbc/8000
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=fmtp:97 mode=20
a=sendrecv`.replace(/(\r\n|\n|\r)/gm, "\r\n")

    call._dialog.callbacks.modify( req, res )

    await call.hangup()

    expect( eventreceived ).to.be.true
    expect( sipcodesent ).to.equal( 200 )
    expect( msgsent.headers.Subject ).to.equal( "Call off hold" )
    expect( msgsent.body ).to.include( "a=sendrecv" )
  } )


  it( "place call on hold - 0.0.0.0", async function() {
    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    let eventreceived = false
    call.on( "call.hold", ( anotherreftocall ) => {
      eventreceived = true
    } )

    await call.answer()

    const req = new srf.req( new srf.options() )
    const res = new srf.res()

    let sipcodesent, msgsent
    res.onsend( ( sipcode, msg ) => {
      sipcodesent = sipcode
      msgsent = msg
    } )

    req.msg.body = `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 0.0.0.0
t=0 0
m=audio 20000 RTP/AVP 97 101
a=rtpmap:97 ilbc/8000
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=fmtp:97 mode=20
a=sendrecv`.replace(/(\r\n|\n|\r)/gm, "\r\n")

    call._dialog.callbacks.modify( req, res )

    await call.hangup()

    expect( eventreceived ).to.be.true
    expect( sipcodesent ).to.equal( 200 )
    expect( msgsent.headers.Subject ).to.equal( "Call on hold" )
    expect( msgsent.body ).to.include( "a=inactive" )
  } )

  /*
  SIP-358. The audio m-line's own c= overrides the session's (RFC 4566 5.7), so
  a phone can hold, or come off hold, with that alone: every re-INVITE here is
  a=sendrecv.
  */

  /**
   * A re-INVITE's SDP, a=sendrecv, with its own c= on the audio m-line.
   * @param { string } session - the session's c= address
   * @param { string } media - the audio m-line's c= address
   * @param { Array< string > } [ extra ] - more lines for the audio m-line
   * @returns { string }
   */
  function reoffer( session, media, extra = [] ) {
    return [
      "v=0",
      "o=- 1608235282228 0 IN IP4 127.0.0.1",
      "s=",
      "c=IN IP4 " + session,
      "t=0 0",
      "m=audio 20000 RTP/AVP 97 101",
      "c=IN IP4 " + media,
      "a=rtpmap:97 ilbc/8000",
      "a=rtpmap:101 telephone-event/8000",
      "a=fmtp:101 0-16",
      "a=fmtp:97 mode=20",
      ...extra,
      "a=sendrecv"
    ].join( "\r\n" ) + "\r\n"
  }

  /**
   * Answer an inbound call and send it re-INVITEs.
   * @param { Array< string > } bodies - each re-INVITE's SDP, in order
   * @returns { Promise< object > } the hold events seen, and our answers
   */
  async function reinvite( bodies ) {
    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    const seen = { "events": [], "answers": [] }
    call.on( "call.hold", () => seen.events.push( "hold" ) )
    call.on( "call.unhold", () => seen.events.push( "unhold" ) )

    await call.answer()

    for( const body of bodies ) {
      const req = new srf.req( new srf.options() )
      const res = new srf.res()
      res.onsend( ( sipcode, msg ) => seen.answers.push( { sipcode, msg } ) )
      req.msg.body = body
      call._dialog.callbacks.modify( req, res )
    }

    await call.hangup()
    return seen
  }

  it( "place call on hold - 0.0.0.0 on the audio m-line", async function() {
    const seen = await reinvite( [ reoffer( "192.168.0.141", "0.0.0.0" ) ] )

    expect( seen.events ).to.deep.equal( [ "hold" ] )
    expect( seen.answers.length ).to.equal( 1 )
    expect( seen.answers[ 0 ].sipcode ).to.equal( 200 )
    expect( seen.answers[ 0 ].msg.headers.Subject ).to.equal( "Call on hold" )
    expect( seen.answers[ 0 ].msg.body ).to.include( "a=inactive" )
  } )

  it( "place call off hold - a real address on the audio m-line, 0.0.0.0 on the session", async function() {
    const seen = await reinvite( [
      reoffer( "0.0.0.0", "0.0.0.0" ),
      reoffer( "0.0.0.0", "192.168.0.141" )
    ] )

    expect( seen.events ).to.deep.equal( [ "hold", "unhold" ] )
    expect( seen.answers.length ).to.equal( 2 )
    expect( seen.answers[ 1 ].sipcode ).to.equal( 200 )
    expect( seen.answers[ 1 ].msg.headers.Subject ).to.equal( "Call off hold" )
    expect( seen.answers[ 1 ].msg.body ).to.include( "a=sendrecv" )
  } )

  it( "0.0.0.0 on an audio m-line using ICE does not hold the call", async function() {
    const seen = await reinvite( [
      reoffer( "192.168.0.141", "0.0.0.0", [ "a=ice-ufrag:K8PO", "a=ice-pwd:3RU9dMh3eDbYsfJIyQ4ki5va" ] )
    ] )

    expect( seen.events ).to.not.include( "hold" )
    expect( seen.answers.length ).to.equal( 1 )
    expect( seen.answers[ 0 ].sipcode ).to.equal( 200 )
    expect( seen.answers[ 0 ].msg.headers.Subject ).to.equal( "Call off hold" )
    expect( seen.answers[ 0 ].msg.body ).to.include( "a=sendrecv" )
  } )
} )
