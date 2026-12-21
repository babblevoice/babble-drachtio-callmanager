
const expect = require( "chai" ).expect
const call = require( "../../lib/call.js" )
const srf = require( "../mock/srf.js" )
const sipauth = require( "@babblevoice/babble-drachtio-auth" )

/* These DO NOT form part of our interface */
const clearcallmanager = require( "../../lib/callmanager.js" )._clear

describe( "xfer", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  beforeEach( function() {
    clearcallmanager()
  } )

  it( "call blind xfer 2 leg no auth", async function() {

    /*
    Client a                           Us                             Client b
    |--------------INVITE ------------>|                                  |(1)
    |<-------------407 proxy auth------|                                  |(2)
    |--------------INVITE w auth ----->|                                  |(3)
    |<-------------200 ok--------------|                                  |(4)
    |                                  |--------------INVITE ------------>|(5)
    |                                  |<-------------200 ok--------------|(6)
    |                                  |<-------------REFER --------------|(7)
    |                                  |--------------202 --------------->|(8)
    |                                  |--------------NOTIFY (100)------->|(9)
    |                                  |<-------------200 ----------------|(10)
    |                                  |--------------NOTIFY (200)------->|(11)
    |                                  |<-------------200 ----------------|(12)
    em.emit( "call.referred", call )
    */

    const srfscenario = new srf.srfscenario()

    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    let referedcall
    call.on( "call.referred", ( r ) => {
      referedcall = r
    } )

    let globalev
    srfscenario.options.em.on( "call.referred", ( r ) => {
      globalev = r
    } )

    const req = new srf.req( new srf.options() )
    const res = new srf.res()

    req.setparsedheader( "refer-to", { "uri": "sip:alice@atlanta.example.com" } )

    let sipcodesent
    res.onsend( ( sipcode ) => {
      sipcodesent = sipcode
    } )

    await call.answer()
    const child = await call.newuac( { "contact": "1000@dummy" } )
    child.referauthrequired = false

    await child._dialog.callbacks.refer( req, res )

    await call.hangup()

    expect( call.hangup_cause.sip ).equal( 487 )
    expect( call.hangup_cause.src ).equal( "us" )
    expect( call.hangup_cause.reason ).equal( "NORMAL_CLEARING" )
    expect( child.hangup_cause.reason ).equal( "BLIND_TRANSFER" )

    expect( sipcodesent ).to.equal( 202 )

    /* should be the same call */
    expect( call.state.refered ).to.be.true
    expect( referedcall.state.refered ).to.be.true
    expect( referedcall.referingtouri ).to.equal( "sip:alice@atlanta.example.com" )

    expect( referedcall.referedby.uuid ).to.equal( child.uuid )
    expect( globalev.referedby.uuid ).to.equal( child.uuid )

    /* the child (the xferer) finishes with sending BYE */
    child._onhangup( "wire" )

  } )

  it( "call blind xfer 2 leg auth", async function() {

    /*
    Client a                           Us                             Client b
    |                                  |<--------------INVITE ------------|(1)
    |                                  |---------------407 auth --------->|(2)
    |                                  |<--------------200 ok-------------|(3)
    |                                  |<--------------INVITE w auth------|(4)
    |                                  |---------------200 ok------------>|(5)
    |<-------------INVITE -------------|                                  |(5)
    |--------------407 proxy auth----->|                                  |(6)
    |<-------------INVITE w auth ------|                                  |(7)
    |--------------200 ok------------->|                                  |(8)
    |                                  |<--------------REFER -------------|(9)
    |                                  |---------------407 -------------->|(10)
    |                                  |<--------------REFER w auth ------|(11)
    |                                  |---------------202 -------------->|(12)
    |                                  |---------------NOTIFY (100)------>|(13)
    |                                  |<--------------200 ---------------|(14)
    |                                  |---------------NOTIFY (200)------>|(15)
    |                                  |<--------------200 ---------------|(16)
    em.emit( "call.referred", call )
    */

    /* Step 1-4 */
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

    /* the INVITE's auth (step 4); the REFER's (step 11) authes the child, a uac */
    srfscenario.options.em.once( "call.authed", ( c ) => {
      expect( c ).to.be.an.instanceof( call )
      expect( c.type ).to.be.an( "string" ).to.be.equal( "uas" )
    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => {
        resolve( call )
      } )
      srfscenario.inbound()
    } )

    /* mock -
    auth example from https://datatracker.ietf.org/doc/html/draft-smith-sipping-auth-examples-01 3.3*/
    c._req.msg.uri = "sip:bob@biloxi.com"
    c._req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi.com", "host": "biloxi.com" } )

    c._res.onsend( ( code ) => {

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
    } )

    let referedcall
    c.on( "call.referred", ( r ) => {
      referedcall = r
    } )

    await c.auth()
    await c.answer()

    /* Step 5-8 */
    const child = await c.newuac( { "contact": "1000@dummy" } )

    /* Step 9-16 */
    const req = new srf.req( new srf.options() )
    const res = new srf.res()

    req.setparsedheader( "refer-to", { "uri": "sip:alice@atlanta.example.com" } )

    const challengedcodes = []
    let sipcodesent
    let authedrefer

    req.msg.uri = "sip:bob@biloxi.com"
    req.setparsedheader( "from", { "params": { "tag": "767sf76wew" }, "uri": "sip:bob@biloxi.com", "host": "biloxi.com" } )

    res.onsend( ( code ) => {

      challengedcodes.push( code )
      if( 407 == code ) {

        child._auth._nonce = "dcd98b7102dd2f0e8b11d0f600bfb0c093"
        child._auth._opaque = "5ccc069c403ebaf9f0171e9517f40e41"

        /* We would normally look here to get nonce and opaque - howevere we are frigging it */
        //let request = msg.headers[ "Proxy-Authenticate" ]
        let request = "Digest realm=\"biloxi.com\", algorithm=MD5, qop=\"auth\", nonce=\"dcd98b7102dd2f0e8b11d0f600bfb0c093\", opaque=\"5ccc069c403ebaf9f0171e9517f40e41\", stale=false"

        /* The items a uac will add */
        request += ", username=\"bob\", nc=00000001,cnonce=\"0a4f113b\","
        request += " uri=\"sip:bob@biloxi.com\","
        request += " response=\"89eb0059246c02b2f6ee02c7961d5ea3\""

        /* make the test for auth simple by breaking nonce count check */
        child._auth._nonceuses = 0

        /* Step 11. The client sends the REFER again with credentials: a new
           request, which comes back through dialog.on( "refer" ) */
        const authedreq = new srf.req( new srf.options() )
        const authedres = new srf.res()
        authedreq.msg.uri = "sip:bob@biloxi.com"
        authedreq.setparsedheader( "refer-to", { "uri": "sip:alice@atlanta.example.com" } )
        authedreq.set( "Proxy-Authorization", request )
        authedres.onsend( ( code ) => { sipcodesent = code } )

        authedrefer = child._dialog.callbacks.refer( authedreq, authedres )
      }
    } )

    await child._dialog.callbacks.refer( req, res )
    await authedrefer

    await c.hangup()

    expect( c.hangup_cause.sip ).equal( 487 )
    expect( c.hangup_cause.src ).equal( "us" )
    expect( c.hangup_cause.reason ).equal( "NORMAL_CLEARING" )
    expect( child.hangup_cause.reason ).equal( "BLIND_TRANSFER" )

    /* the first REFER gets the challenge and nothing more; the second the 202 */
    expect( challengedcodes ).to.deep.equal( [ 407 ] )
    expect( sipcodesent ).to.equal( 202 )

    /* should be the same call */
    expect( c.state.refered ).to.be.true
    expect( referedcall.state.refered ).to.be.true
    expect( referedcall.referingtouri ).to.equal( "sip:alice@atlanta.example.com" )

    expect( referedcall.referedby.uuid ).to.equal( child.uuid )

    /* the child (the xferer) finishes with sending BYE */
    child._onhangup( "wire" )

  } )

  it( "call attended xfer 2 leg no auth", async function() {
    /* using terminology referenced in call.js */
    const srfscenario = new srf.srfscenario()

    const b_1 = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    const a_1 = await b_1.newuac( { "contact": "1000@dummy" } )

    const b_2 = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    /* needed for _dialog.on... */
    await b_2.answer()

    const c_1 = await b_2.newuac( { "contact": "1001@dummy" } )

    /* now we refer b_2 to b_1 */
    const req = new srf.req( new srf.options() )
    const res = new srf.res()

    const xfermessages = []
    res.onsend( ( sipcode, msg ) => {
      xfermessages.push( {
        "code": sipcode,
        "msg": msg
      } )
    } )

    b_2._dialog.on( "request", ( options ) => {
      xfermessages.push( options )
    } )

    /* Refer-To: <sip:dave@denver.example.org?Replaces=12345%40192.168.118.3%3B
              to-tag%3D12345%3Bfrom-tag%3D5FFE-3994> */
    const callid = b_1.sip.callid
    const totag = b_1.sip.tags.local
    const fromtag = b_1.sip.tags.remote
    const referto = `sip:1000@dummy.com?Replaces=${callid}%3Bto-tag%3D${totag}%3Bfrom-tag%3D${fromtag}`
    req.setparsedheader( "refer-to", { "uri": referto } )

    b_2.referauthrequired = false
    await b_2._dialog.callbacks.refer( req, res )

    /* As part of the process the b_2 client will send us a hangup */
    await b_2._onhangup( "wire" )

    /* these two now have a chat before hanging up */
    await a_1.hangup()
    await c_1.hangup()

    expect( b_1.hangup_cause.sip ).equal( 487 )
    expect( b_1.hangup_cause.src ).equal( "us" )
    expect( b_1.hangup_cause.reason ).equal( "ATTENDED_TRANSFER" )

    expect( b_2.state.cleaned ).to.be.true
    expect( b_2.hangup_cause.sip ).equal( 487 )
    expect( b_2.hangup_cause.src ).equal( "wire" )
    expect( b_2.hangup_cause.reason ).equal( "ATTENDED_TRANSFER" )

    expect( a_1.state.refered ).to.be.true
    expect( a_1.hangup_cause.sip ).equal( 487 )
    expect( a_1.hangup_cause.src ).equal( "us" )
    expect( a_1.hangup_cause.reason ).equal( "NORMAL_CLEARING" )

    expect( c_1.hangup_cause.sip ).equal( 487 )
    expect( c_1.hangup_cause.src ).equal( "us" )
    expect( c_1.hangup_cause.reason ).equal( "NORMAL_CLEARING" )

    expect( xfermessages[ 0 ].code ).to.equal( 202 )
    expect( xfermessages[ 1 ].method ).to.equal( "NOTIFY" )
    expect( xfermessages[ 1 ].body ).to.include( "SIP/2.0 100" )
    expect( xfermessages[ 1 ].headers[ "Subscription-State" ] ).to.include( "active;expires" )
    expect( xfermessages[ 1 ].headers[ "Content-Type" ] ).to.equal( "message/sipfrag;version=2.0" )

    expect( xfermessages[ 2 ].method ).to.equal( "NOTIFY" )
    expect( xfermessages[ 2 ].body ).to.include( "SIP/2.0 200" )
    expect( xfermessages[ 2 ].headers[ "Subscription-State" ] ).to.equal( "terminated;reason=complete" )
    expect( xfermessages[ 2 ].headers[ "Content-Type" ] ).to.equal( "message/sipfrag;version=2.0" )

  } )
} )

/*
SIP-320. A phone sends a REFER without credentials; we challenge it, and the
phone sends the REFER again with credentials: a new request, on a new
transaction, which runs dialog.on( "refer" ) a second time. The challenged
REFER's handler must end at the challenge, and the second REFER run the
transfer. If both handlers go on, whichever reaches the transfer first runs it
and the other is answered 400: the challenged REFER, on a transaction already
answered, or the REFER with the credentials, if it is the one that loses.
*/
describe( "xfer - REFER challenged for auth", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  beforeEach( function() {
    clearcallmanager()
  } )

  const username = "bob"
  const secret = "zanzibar"

  const options = {
    "userlookup": async ( u, realm ) => {
      return { "secret": secret, "username": u, "realm": realm }
    }
  }

  /**
   * A REFER as a phone sends it, with its own record of the responses we send.
   * @param { string } referto
   */
  function refer( referto ) {
    const req = new srf.req( new srf.options() )
    req.msg.method = "REFER"
    req.setparsedheader( "refer-to", { "uri": referto } )

    const res = new srf.res()
    const sent = []
    const msgs = []
    let onfirst
    const first = new Promise( ( resolve ) => { onfirst = resolve } )
    res.onsend( ( code, msg ) => {
      sent.push( code )
      msgs.push( msg )
      onfirst( code )
    } )

    return { req, res, sent, msgs, first }
  }

  /**
   * Answer the challenge call sent, as the phone would: its nonce and opaque,
   * with a response worked out for this request.
   * @param { object } c - the call that challenged
   * @param { object } req
   * @param { string } [ password ] - the phone's, if not the right one
   * @param { object } [ a ] - the auth whose challenge the phone answers, if
   * not the call's own (a registration's, say)
   * @param { string } [ nc ] - the phone's count of its uses of the nonce
   */
  function addcredentials( c, req, password = secret, a = c._auth, nc = "00000001" ) {
    const uri = "sip:" + username + "@" + a._realm
    const cnonce = "0a4f113b"
    const response = a.calcauthhash( username, password, a._realm, uri, req.msg.method, cnonce, nc )

    req.set( a._responseheader,
      `Digest username="${username}", realm="${a._realm}", nonce="${a._nonce}", ` +
      `uri="${uri}", response="${response}", algorithm=MD5, opaque="${a._opaque}", ` +
      `qop=auth, nc=${nc}, cnonce="${cnonce}"` )
  }

  /**
   * Send REFER #1 with no credentials, wait for its challenge, then send
   * REFER #2 with credentials. Resolves once both handlers have finished.
   * @param { object } c - the call the phone sends the REFERs on
   * @param { string } referto
   */
  async function challengedrefer( c, referto ) {
    const first = refer( referto )
    const second = refer( referto )

    const firstdone = c._dialog.callbacks.refer( first.req, first.res )
    const challenge = await first.first
    expect( [ 401, 407 ] ).to.include( challenge )

    addcredentials( c, second.req )
    const seconddone = c._dialog.callbacks.refer( second.req, second.res )

    await Promise.all( [ firstdone, seconddone ] )

    return { first, second }
  }

  it( "blind xfer runs once, on the REFER that carries the credentials", async function() {

    const srfscenario = new srf.srfscenario( options )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    await c.answer()
    const child = await c.newuac( { "contact": "1000@dummy" } )

    const referred = []
    srfscenario.options.em.on( "call.referred", ( r ) => referred.push( r ) )

    const notifies = []
    child._dialog.on( "request", ( o ) => {
      if( "NOTIFY" === o.method ) notifies.push( o.headers[ "Subscription-State" ] )
    } )

    const { first, second } = await challengedrefer( child, "sip:alice@atlanta.example.com" )

    /* the challenge is REFER #1's only response */
    expect( first.sent ).to.have.lengthOf( 1 )
    expect( [ 401, 407 ] ).to.include( first.sent[ 0 ] )

    /* REFER #2 is accepted and is the one that transfers */
    expect( second.sent ).to.deep.equal( [ 202 ] )
    expect( referred ).to.have.lengthOf( 1 )
    expect( referred[ 0 ].uuid ).to.equal( c.uuid )
    expect( referred[ 0 ].referingtouri ).to.equal( "sip:alice@atlanta.example.com" )
    expect( notifies ).to.deep.equal( [ "active;expires=60", "terminated;reason=complete" ] )

    expect( child.hangup_cause.reason ).equal( "BLIND_TRANSFER" )

    await c.hangup()
    child._onhangup( "wire" )
  } )

  it( "attended xfer runs once, on the REFER that carries the credentials", async function() {

    /* using terminology referenced in call.js */
    const srfscenario = new srf.srfscenario( options )

    const b_1 = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )
    /* the call the REFER replaces is of the user who signs it (SIP-344) */
    b_1.entity = { "uri": username + "@dummy.com" }

    const a_1 = await b_1.newuac( { "contact": "1000@dummy" } )

    const b_2 = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    /* needed for _dialog.on... */
    await b_2.answer()

    const c_1 = await b_2.newuac( { "contact": "1001@dummy" } )

    const notifies = []
    b_2._dialog.on( "request", ( o ) => {
      if( "NOTIFY" === o.method ) notifies.push( o.headers[ "Subscription-State" ] )
    } )

    let adopts = 0
    const adopt = a_1.adopt.bind( a_1 )
    a_1.adopt = ( ...args ) => {
      adopts++
      return adopt( ...args )
    }

    const callid = b_1.sip.callid
    const totag = b_1.sip.tags.local
    const fromtag = b_1.sip.tags.remote
    const referto = `sip:1000@dummy.com?Replaces=${callid}%3Bto-tag%3D${totag}%3Bfrom-tag%3D${fromtag}`

    const { first, second } = await challengedrefer( b_2, referto )

    /* the challenge is REFER #1's only response */
    expect( first.sent ).to.have.lengthOf( 1 )
    expect( [ 401, 407 ] ).to.include( first.sent[ 0 ] )

    /* REFER #2 is accepted and is the one that transfers */
    expect( second.sent ).to.deep.equal( [ 202 ] )
    expect( adopts ).to.equal( 1 )
    expect( notifies ).to.deep.equal( [ "active;expires=60", "terminated;reason=complete" ] )
    expect( a_1.state.refered ).to.be.true
    expect( b_1.hangup_cause.reason ).to.equal( "ATTENDED_TRANSFER" )

    await b_2._onhangup( "wire" )
    await a_1.hangup()
    await c_1.hangup()
  } )

  /*
  SIP-326. A REFER that fails auth is refused on its own transaction, with a
  403, and the call it was sent on stays up. It used to get no response at
  all, and the transferor's leg was hung up with 403, as if it were an INVITE
  failing auth. A challenge the phone never answers must not end the call
  either: auth()'s 5 s timer used to hang it up with 408.
  */
  describe( "a REFER that fails auth leaves the call up", function() {

    const wrong = "not" + secret

    /**
     * An answered inbound call with a second leg, the phone on which sends the
     * REFERs, and a record of anything that ends, transfers or auths that leg.
     * @param { object } [ more ] - more callmanager options, e.g. a registrar
     */
    async function twolegs( more = {} ) {
      const srfscenario = new srf.srfscenario( { ...options, ...more } )

      const c = await new Promise( ( resolve ) => {
        srfscenario.oncall( async ( call ) => { resolve( call ) } )
        srfscenario.inbound()
      } )

      await c.answer()
      const child = await c.newuac( { "contact": "1000@dummy" } )

      const seen = { "byes": 0, "referred": 0, "authstarts": 0, "authed": 0, "failed": 0 }
      const destroy = child._dialog.destroy.bind( child._dialog )
      child._dialog.destroy = ( ...args ) => {
        seen.byes++
        return destroy( ...args )
      }

      const em = srfscenario.options.em
      em.on( "call.referred", () => seen.referred++ )
      em.on( "call.auth.start", ( a ) => { if( a.call === child ) seen.authstarts++ } )
      em.on( "call.authed", ( a ) => { if( a === child ) seen.authed++ } )
      em.on( "call.authed.failed", ( a ) => { if( a === child ) seen.failed++ } )

      return { c, child, seen }
    }

    /**
     * Both legs are up, and nothing has ended the REFERs' leg.
     * @param { object } c
     * @param { object } child
     * @param { object } seen
     */
    function bothup( c, child, seen ) {
      expect( child.destroyedcancelledorhungup ).to.not.be.ok
      expect( child.hangup_cause ).to.be.undefined
      expect( seen.byes ).to.equal( 0 )
      expect( c.destroyedcancelledorhungup ).to.not.be.ok
    }

    /**
     * REFER #1 with no credentials, then, once it is challenged, REFER #2
     * with the wrong password. Resolves once both handlers have finished.
     * @param { object } child
     */
    async function badcredentials( child ) {
      const first = refer( "sip:alice@atlanta.example.com" )
      const second = refer( "sip:alice@atlanta.example.com" )

      const firstdone = child._dialog.callbacks.refer( first.req, first.res )
      await first.first

      addcredentials( child, second.req, wrong )
      await child._dialog.callbacks.refer( second.req, second.res )
      await firstdone

      return { first, second }
    }

    it( "a REFER with the wrong password, after a challenge, is answered 403", async function() {
      const { c, child, seen } = await twolegs()

      const { first, second } = await badcredentials( child )

      expect( first.sent ).to.deep.equal( [ 407 ] )
      expect( second.sent ).to.deep.equal( [ 403 ] )
      expect( seen.failed ).to.equal( 1 )
      /* the leg stays up, so it must not take on a user whose password failed */
      expect( seen.authstarts ).to.equal( 0 )
      expect( seen.referred ).to.equal( 0 )
      bothup( c, child, seen )

      await c.hangup()
    } )

    it( "a REFER with the wrong password, and no challenge first, is answered 403", async function() {
      const { c, child, seen } = await twolegs()

      const only = refer( "sip:alice@atlanta.example.com" )
      addcredentials( child, only.req, wrong )
      await child._dialog.callbacks.refer( only.req, only.res )

      expect( only.sent ).to.deep.equal( [ 403 ] )
      expect( seen.failed ).to.equal( 1 )
      expect( seen.authstarts ).to.equal( 0 )
      expect( seen.referred ).to.equal( 0 )
      bothup( c, child, seen )

      await c.hangup()
    } )

    it( "a REFER whose nonce has gone stale is challenged again, and the answer to that transfers", async function() {
      const { c, child, seen } = await twolegs()

      const first = refer( "sip:alice@atlanta.example.com" )
      const second = refer( "sip:alice@atlanta.example.com" )
      const third = refer( "sip:alice@atlanta.example.com" )

      const firstdone = child._dialog.callbacks.refer( first.req, first.res )
      await first.first

      /* the nonce has been used as often as auth allows */
      child._auth._nonceuses = child._auth._maxcnonces + 1
      addcredentials( child, second.req )
      await child._dialog.callbacks.refer( second.req, second.res )

      expect( second.sent ).to.deep.equal( [ 407 ] )
      expect( second.msgs[ 0 ].headers[ "Proxy-Authenticate" ] ).to.include( "stale=true" )
      bothup( c, child, seen )

      addcredentials( child, third.req )
      await child._dialog.callbacks.refer( third.req, third.res )
      await firstdone

      expect( first.sent ).to.deep.equal( [ 407 ] )
      expect( third.sent ).to.deep.equal( [ 202 ] )
      expect( seen.authstarts ).to.equal( 1 )
      expect( seen.authed ).to.equal( 1 )
      expect( seen.failed ).to.equal( 0 )
      expect( seen.referred ).to.equal( 1 )
      expect( child.hangup_cause.reason ).to.equal( "BLIND_TRANSFER" )

      await c.hangup()
      child._onhangup( "wire" )
    } )

    /* SIP-328 */
    it( "a REFER with credentials for a nonce nobody here gave is challenged with a new nonce, and the answer transfers", async function() {
      const { c, child, seen } = await twolegs()

      /* the phone answers a challenge nobody here gave: an old call's, say */
      const old = sipauth.create( true )
      old._realm = "dummy.com"

      const first = refer( "sip:alice@atlanta.example.com" )
      const second = refer( "sip:alice@atlanta.example.com" )

      addcredentials( child, first.req, secret, old )
      await child._dialog.callbacks.refer( first.req, first.res )

      /* challenged afresh rather than refused, with stale=false as for an
         INVITE: the old answer is not checked */
      expect( first.sent ).to.deep.equal( [ 407 ] )
      expect( first.msgs[ 0 ].headers[ "Proxy-Authenticate" ] ).to.include( "stale=false" )
      expect( first.msgs[ 0 ].headers[ "Proxy-Authenticate" ] ).to.not.include( old._nonce )
      expect( seen.failed ).to.equal( 0 )
      expect( seen.authstarts ).to.equal( 0 )
      bothup( c, child, seen )

      addcredentials( child, second.req )
      await child._dialog.callbacks.refer( second.req, second.res )

      expect( second.sent ).to.deep.equal( [ 202 ] )
      expect( seen.authed ).to.equal( 1 )
      expect( seen.failed ).to.equal( 0 )
      expect( seen.referred ).to.equal( 1 )
      expect( child.hangup_cause.reason ).to.equal( "BLIND_TRANSFER" )

      await c.hangup()
      child._onhangup( "wire" )
    } )

    it( "a REFER with credentials for the registrar's nonce is checked with its auth at once, and transfers", async function() {
      /* the registrar's auth for the phone's registration */
      const registration = sipauth.create( true )
      registration._realm = "dummy.com"
      const registrar = { getauth: () => registration }

      const { c, child, seen } = await twolegs( { registrar } )

      const only = refer( "sip:alice@atlanta.example.com" )
      addcredentials( child, only.req, secret, registration )
      await child._dialog.callbacks.refer( only.req, only.res )

      /* no challenge: the phone's credentials answer the registrar's */
      expect( only.sent ).to.deep.equal( [ 202 ] )
      expect( child._auth ).to.equal( registration )
      expect( seen.authstarts ).to.equal( 1 )
      expect( seen.authed ).to.equal( 1 )
      expect( seen.failed ).to.equal( 0 )
      expect( seen.referred ).to.equal( 1 )
      expect( child.hangup_cause.reason ).to.equal( "BLIND_TRANSFER" )

      await c.hangup()
      child._onhangup( "wire" )
    } )

    it( "a REFER that cannot be challenged (no domain in its From) is answered 403", async function() {
      const { c, child, seen } = await twolegs()

      const only = refer( "sip:alice@atlanta.example.com" )
      /* a host with no dot: auth 1.3.1 finds no realm in it and leaves the 403
         to us, and auth since SIP-305 sends its own 403 "Unknown domain". Not
         an IP address, which auth since SIP-305 takes as the realm (SIP-338). */
      only.req.setparsedheader( "from", { "uri": "sip:1000@nodomain", "params": { "tag": "767sf76wew" } } )

      /* the race: before the fix, nothing answered this REFER until auth's timer fired */
      const handled = child._dialog.callbacks.refer( only.req, only.res )
      await Promise.race( [ handled, new Promise( ( resolve ) => setTimeout( resolve, 200 ) ) ] )

      expect( only.sent ).to.deep.equal( [ 403 ] )
      expect( seen.referred ).to.equal( 0 )
      bothup( c, child, seen )

      await c.hangup()
      await handled
    } )

    it( "no auth timer ends the call after a REFER challenge, never answered or answered with the wrong password", async function() {
      /* auth()'s timer is 5 s: wait past it */
      this.timeout( 8000 )
      this.slow( 7000 )

      const unanswered = await twolegs()
      const challenge = refer( "sip:alice@atlanta.example.com" )
      const handled = unanswered.child._dialog.callbacks.refer( challenge.req, challenge.res )
      await challenge.first

      const refused = await twolegs()
      await badcredentials( refused.child )

      await new Promise( ( resolve ) => setTimeout( resolve, 5500 ) )

      expect( challenge.sent ).to.deep.equal( [ 407 ] )
      bothup( unanswered.c, unanswered.child, unanswered.seen )
      bothup( refused.c, refused.child, refused.seen )

      await unanswered.c.hangup()
      await refused.c.hangup()
      await handled
    } )
  } )

  /*
  SIP-334. A REFER on a call with no other leg is authed as on any call, and
  one that passes has no one to transfer. Either way the call stays up. These
  replace an xit from 2024 that expected 400 for a REFER with no credentials,
  which auth now challenges.
  */
  describe( "a REFER on a call with no other leg", function() {

    /**
     * An answered inbound call and nothing else, the phone on which sends the
     * REFERs, and a record of its auth and transfer events.
     * @param { function } userlookup
     */
    async function oneleg( userlookup ) {
      const srfscenario = new srf.srfscenario( { userlookup } )

      const c = await new Promise( ( resolve ) => {
        srfscenario.oncall( async ( call ) => { resolve( call ) } )
        srfscenario.inbound()
      } )

      await c.answer()

      const seen = { "referred": 0, "authed": 0, "failed": 0 }
      const em = srfscenario.options.em
      em.on( "call.referred", () => seen.referred++ )
      em.on( "call.authed", ( a ) => { if( a === c ) seen.authed++ } )
      em.on( "call.authed.failed", ( a ) => { if( a === c ) seen.failed++ } )

      return { c, seen }
    }

    it( "with credentials for a user nobody knows, it is answered 403, and the call stays up", async function() {
      const { c, seen } = await oneleg( async () => undefined )

      const only = refer( "sip:alice@atlanta.example.com" )
      addcredentials( c, only.req )
      await c._dialog.callbacks.refer( only.req, only.res )

      expect( only.sent ).to.deep.equal( [ 403 ] )
      expect( seen.failed ).to.equal( 1 )
      expect( seen.authed ).to.equal( 0 )
      expect( seen.referred ).to.equal( 0 )
      expect( c.destroyedcancelledorhungup ).to.not.be.ok
      expect( c.hangup_cause ).to.be.undefined

      await c.hangup()
    } )

    it( "once it passes auth, it is answered 400, as there is no one to transfer, and the call stays up", async function() {
      const { c, seen } = await oneleg( options.userlookup )

      const only = refer( "sip:alice@atlanta.example.com" )
      addcredentials( c, only.req )
      await c._dialog.callbacks.refer( only.req, only.res )

      expect( only.sent ).to.deep.equal( [ 400 ] )
      expect( only.msgs[ 0 ] ).to.equal( "We have no-one to refer" )
      expect( seen.authed ).to.equal( 1 )
      expect( seen.failed ).to.equal( 0 )
      expect( seen.referred ).to.equal( 0 )
      expect( c.state.refered ).to.be.false
      expect( c.destroyedcancelledorhungup ).to.not.be.ok
      expect( c.hangup_cause ).to.be.undefined

      await c.hangup()
    } )
  } )

  /*
  SIP-331. #authrefer awaits userlookup before it checks a REFER's
  credentials, and the call can end, or begin to, in that time. A REFER on a
  call that has ended or is hanging up is answered 487, and neither auths nor
  transfers the call. It used to fire the auth events for an ended call and
  answer nothing, and to run the transfer on a call still hanging up.
  */
  describe( "a REFER whose call ends while its credentials are checked", function() {

    /**
     * An answered inbound call with a second leg. The phone on the inbound
     * leg sends the REFERs, and userlookup waits until the test releases it.
     */
    async function twolegsheldlookup() {
      let lookedup
      const lookingup = new Promise( ( resolve ) => { lookedup = resolve } )
      let release
      const released = new Promise( ( resolve ) => { release = resolve } )

      const srfscenario = new srf.srfscenario( {
        "userlookup": async ( u, realm ) => {
          lookedup()
          await released
          return { "secret": secret, "username": u, "realm": realm }
        }
      } )

      const c = await new Promise( ( resolve ) => {
        srfscenario.oncall( async ( call ) => { resolve( call ) } )
        srfscenario.inbound()
      } )

      await c.answer()
      const child = await c.newuac( { "contact": "1000@dummy" } )

      const seen = { "referred": 0, "authstarts": 0, "authed": 0, "failed": 0, "notifies": 0 }
      const em = srfscenario.options.em
      em.on( "call.referred", () => seen.referred++ )
      em.on( "call.auth.start", ( a ) => { if( a.call === c ) seen.authstarts++ } )
      em.on( "call.authed", ( a ) => { if( a === c ) seen.authed++ } )
      em.on( "call.authed.failed", ( a ) => { if( a === c ) seen.failed++ } )
      c._dialog.on( "request", ( o ) => { if( "NOTIFY" === o.method ) seen.notifies++ } )

      return { c, child, seen, lookingup, release }
    }

    /**
     * Hold a dialog's BYE: its destroy() resolves only once the BYE is
     * answered, as srf's does.
     * @param { object } dialog
     * @returns { function } - answers the BYE
     */
    function holdbye( dialog ) {
      let answer
      const answered = new Promise( ( resolve ) => { answer = resolve } )
      const destroy = dialog.destroy.bind( dialog )
      dialog.destroy = async ( ...args ) => {
        await answered
        return destroy( ...args )
      }
      return answer
    }

    /**
     * Send a REFER with credentials on c, and resolve once its user is being
     * looked up.
     * @param { object } c
     * @param { Promise } lookingup
     * @param { string } [ password ]
     */
    async function referduringlookup( c, lookingup, password = secret ) {
      const r = refer( "sip:alice@atlanta.example.com" )
      addcredentials( c, r.req, password )
      r.done = c._dialog.callbacks.refer( r.req, r.res )
      await lookingup
      return r
    }

    /**
     * Nothing has authed the REFER's leg or transferred the call.
     * @param { object } c
     * @param { object } child
     * @param { object } seen
     */
    function noauthnoxfer( c, child, seen ) {
      expect( seen.authstarts ).to.equal( 0 )
      expect( seen.authed ).to.equal( 0 )
      expect( seen.failed ).to.equal( 0 )
      expect( c.state.authed ).to.be.false
      expect( seen.referred ).to.equal( 0 )
      expect( seen.notifies ).to.equal( 0 )
      expect( child.state.refered ).to.be.false
    }

    it( "the call has hung up: the REFER is answered 487, and nothing is authed or transferred", async function() {
      const { c, child, seen, lookingup, release } = await twolegsheldlookup()
      const r = await referduringlookup( c, lookingup )

      await c.hangup()
      expect( c.destroyed ).to.be.true

      release()
      await r.done

      expect( r.sent ).to.deep.equal( [ 487 ] )
      noauthnoxfer( c, child, seen )

      await child.hangup()
    } )

    it( "the call has hung up: a REFER with the wrong password is answered 487, not 403", async function() {
      const { c, child, seen, lookingup, release } = await twolegsheldlookup()
      const r = await referduringlookup( c, lookingup, "not" + secret )

      await c.hangup()

      release()
      await r.done

      expect( r.sent ).to.deep.equal( [ 487 ] )
      noauthnoxfer( c, child, seen )

      await child.hangup()
    } )

    it( "our BYE is not yet answered: the REFER is answered 487, and nothing is authed or transferred", async function() {
      const { c, child, seen, lookingup, release } = await twolegsheldlookup()
      const answerbye = holdbye( c._dialog )
      const r = await referduringlookup( c, lookingup )

      const hangingup = c.hangup()
      expect( c._state._hangup ).to.be.true
      expect( c.destroyed ).to.be.false

      release()
      await r.first
      answerbye()
      await hangingup
      await r.done

      expect( r.sent ).to.deep.equal( [ 487 ] )
      noauthnoxfer( c, child, seen )

      await child.hangup()
    } )

    it( "the phone's BYE, while its call hangs up the other leg: the REFER is answered 487, and nothing is authed or transferred", async function() {
      const { c, child, seen, lookingup, release } = await twolegsheldlookup()
      /* c is not destroyed until its other leg's BYE is answered */
      const answerbye = holdbye( child._dialog )
      const r = await referduringlookup( c, lookingup )

      const hangingup = c._onhangup( "wire" )
      expect( c._state._onhangup ).to.be.true
      /* a hangup from the wire counts as hanging up (SIP-335) */
      expect( c.destroyedcancelledorhungup ).to.be.true

      release()
      await r.first
      answerbye()
      await hangingup
      await r.done

      expect( r.sent ).to.deep.equal( [ 487 ] )
      noauthnoxfer( c, child, seen )
      expect( child.destroyed ).to.be.true
    } )

    it( "with no auth required, a REFER that comes in while our BYE is not yet answered is answered 487, and doesn't transfer", async function() {
      const { c, child, seen } = await twolegsheldlookup()
      c.referauthrequired = false
      const answerbye = holdbye( c._dialog )

      const hangingup = c.hangup()

      const r = refer( "sip:alice@atlanta.example.com" )
      const done = c._dialog.callbacks.refer( r.req, r.res )
      await r.first
      answerbye()
      await hangingup
      await done

      expect( r.sent ).to.deep.equal( [ 487 ] )
      noauthnoxfer( c, child, seen )

      await child.hangup()
    } )
  } )

  /*
  SIP-336. hangup( reason, true ) on an answered call with a 486 or a 480
  plays the engaged or unobtainable tone, and hangs the call up 5 s later. The
  call is ending all that time, so a REFER during the tone is answered 487 and
  doesn't transfer. The phone's BYE, or a hangup(), during the tone still ends
  the call at once.
  */
  describe( "a call playing its hangup tone", function() {

    /**
     * An answered inbound call with a second leg, playing the tone for reason.
     * @param { object } reason - 486 or 480
     */
    async function twolegsplayingtone( reason ) {
      const srfscenario = new srf.srfscenario( options )

      const c = await new Promise( ( resolve ) => {
        srfscenario.oncall( async ( call ) => { resolve( call ) } )
        srfscenario.inbound()
      } )

      await c.answer()
      const child = await c.newuac( { "contact": "1000@dummy" } )

      const seen = { "referred": 0 }
      srfscenario.options.em.on( "call.referred", () => seen.referred++ )

      await c.hangup( reason, true )
      expect( c.destroyed, "still up while the tone plays" ).to.be.false

      return { c, child, seen }
    }

    for( const reason of [ call.hangupcodes.USER_BUSY, call.hangupcodes.TEMPORARILY_UNAVAILABLE ] ) {
      it( `a REFER during the ${reason.sip} tone is answered 487, and doesn't transfer`, async function() {
        const { c, child, seen } = await twolegsplayingtone( reason )
        c.referauthrequired = false

        const r = refer( "sip:alice@atlanta.example.com" )
        await c._dialog.callbacks.refer( r.req, r.res )

        expect( r.sent ).to.deep.equal( [ 487 ] )
        expect( seen.referred ).to.equal( 0 )
        expect( c.state.refered ).to.be.false
        expect( child.state.refered ).to.be.false
        expect( c.destroyedcancelledorhungup ).to.be.true

        await c.hangup()
        await child.hangup()
      } )
    }

    it( "the phone's BYE during the tone ends the call at once", async function() {
      const { c, child } = await twolegsplayingtone( call.hangupcodes.USER_BUSY )

      const start = Date.now()
      c._dialog.callbacks.destroy()
      await c.waitforhangup()

      expect( c.destroyed ).to.be.true
      expect( Date.now() - start ).to.be.below( 1000 )
      expect( c.hangup_cause.reason ).to.equal( "USER_BUSY" )

      await child.hangup()
    } )

    it( "a hangup() during the tone ends the call at once", async function() {
      const { c, child } = await twolegsplayingtone( call.hangupcodes.TEMPORARILY_UNAVAILABLE )

      const start = Date.now()
      await c.hangup()

      expect( c.destroyed ).to.be.true
      expect( Date.now() - start ).to.be.below( 1000 )

      await child.hangup()
    } )
  } )

  /**
   * Sign req as user@realm, answering the challenge of auth a. The response is
   * worked out with a's realm, as verifyauth checks it, whatever realm the
   * credentials name: the realm they name only says whose password to look up.
   * @param { object } a - the auth whose challenge is answered
   * @param { object } req
   * @param { string } user
   * @param { string } realm
   * @param { string } [ password ]
   */
  function signas( a, req, user, realm, password = secret ) {
    const uri = "sip:" + user + "@" + a._realm
    const nc = "00000001"
    const cnonce = "0a4f113b"
    const response = a.calcauthhash( user, password, a._realm, uri, req.msg.method, cnonce, nc )

    req.set( a._responseheader,
      `Digest username="${user}", realm="${realm}", nonce="${a._nonce}", ` +
      `uri="${uri}", response="${response}", algorithm=MD5, opaque="${a._opaque}", ` +
      `qop=auth, nc=${nc}, cnonce="${cnonce}"` )
  }

  /**
   * An answered inbound call with a second leg, the phone on which sends the
   * REFERs, with a count of user lookups and a record of anything that ends,
   * transfers or auths that leg.
   * @param { object } [ legoptions ] - more newuac options for the second leg, e.g. its entity
   * @param { function } [ lookup ] - userlookup, if not options'
   */
  async function twolegscounted( legoptions = {}, lookup = options.userlookup ) {
    const counts = { "lookups": 0 }
    const srfscenario = new srf.srfscenario( {
      "userlookup": async ( u, realm ) => {
        counts.lookups++
        return lookup( u, realm )
      }
    } )

    const c = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    await c.answer()
    const child = await c.newuac( { "contact": "1000@dummy", ...legoptions } )

    const seen = { "byes": 0, "referred": 0, "authstarts": 0, "authed": 0, "failed": 0 }
    const destroy = child._dialog.destroy.bind( child._dialog )
    child._dialog.destroy = ( ...args ) => {
      seen.byes++
      return destroy( ...args )
    }

    const em = srfscenario.options.em
    em.on( "call.referred", () => seen.referred++ )
    em.on( "call.auth.start", ( a ) => { if( a.call === child ) seen.authstarts++ } )
    em.on( "call.authed", ( a ) => { if( a === child ) seen.authed++ } )
    em.on( "call.authed.failed", ( a ) => { if( a === child ) seen.failed++ } )

    return { c, child, seen, counts }
  }

  /**
   * The REFERs' leg is up, and nothing has ended or transferred it.
   * @param { object } c
   * @param { object } child
   * @param { object } seen
   */
  function stillup( c, child, seen ) {
    expect( child.destroyedcancelledorhungup ).to.not.be.ok
    expect( child.hangup_cause ).to.be.undefined
    expect( seen.byes ).to.equal( 0 )
    expect( seen.referred ).to.equal( 0 )
    expect( c.destroyedcancelledorhungup ).to.not.be.ok
  }

  /*
  SIP-320. A REFER that fails auth leaves its call up (SIP-326), so a phone
  could go on guessing passwords on the call for as long as it lasted, each
  guess a user lookup, with nothing to stop it: a nonce used too often goes
  stale, and its challenge hands out a new one. Once REFERs on a call have
  failed auth 3 times, every REFER on it is refused 403, and nothing more is
  looked up.
  */
  describe( "a phone that keeps failing a REFER's auth", function() {

    const wrong = "not" + secret

    /**
     * Send a REFER on child, signed by prepare, and resolve to its responses.
     * @param { object } child
     * @param { function( object ): void } [ prepare ] - signs the REFER, or leaves it unsigned
     */
    async function sendrefer( child, prepare = () => {} ) {
      const r = refer( "sip:alice@atlanta.example.com" )
      prepare( r.req )
      await child._dialog.callbacks.refer( r.req, r.res )
      return r.sent
    }

    it( "after 3 failures, a REFER is answered 403 without a lookup, whatever it carries", async function() {
      const { c, child, seen, counts } = await twolegscounted()

      for( let i = 0; 3 > i; i++ ) {
        expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )
      }
      expect( counts.lookups ).to.equal( 3 )
      expect( seen.failed ).to.equal( 3 )

      /* the wrong password again, the right one, and none at all */
      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )
      expect( await sendrefer( child, ( req ) => addcredentials( child, req ) ) ).to.deep.equal( [ 403 ] )
      expect( await sendrefer( child ) ).to.deep.equal( [ 403 ] )

      expect( counts.lookups ).to.equal( 3 )
      expect( seen.authstarts ).to.equal( 0 )
      expect( seen.authed ).to.equal( 0 )
      stillup( c, child, seen )

      await c.hangup()
    } )

    it( "a nonce gone stale, and challenged afresh, gives the phone no more tries", async function() {
      const { c, child, seen, counts } = await twolegscounted()

      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )
      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )

      /* the nonce has been used as often as auth allows: a new challenge */
      child._auth._nonceuses = child._auth._maxcnonces + 1
      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 407 ] )
      expect( counts.lookups ).to.equal( 3 )

      expect( await sendrefer( child, ( req ) => addcredentials( child, req ) ) ).to.deep.equal( [ 403 ] )
      expect( counts.lookups ).to.equal( 3 )
      stillup( c, child, seen )

      await c.hangup()
    } )

    it( "a REFER that passes starts the count again", async function() {
      const { c, child, seen, counts } = await twolegscounted()
      /* a Replaces that names no call: auth passes, then the transfer is refused */
      const nomatch = ( req ) => {
        req.setparsedheader( "refer-to", { "uri": "sip:1000@dummy.com?Replaces=nocall%3Bto-tag%3Dnone%3Bfrom-tag%3Dnone" } )
        addcredentials( child, req )
      }

      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )
      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )
      expect( await sendrefer( child, nomatch ) ).to.deep.equal( [ 400 ] )

      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )
      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )
      /* the phone's second use of the nonce, so its next nc */
      expect( await sendrefer( child, ( req ) => addcredentials( child, req, secret, child._auth, "00000002" ) ) ).to.deep.equal( [ 202 ] )

      expect( counts.lookups ).to.equal( 6 )
      expect( seen.referred ).to.equal( 1 )

      await c.hangup()
      child._onhangup( "wire" )
    } )

    it( "a REFER that passes after fewer than 3 failures transfers", async function() {
      const { c, child, seen, counts } = await twolegscounted()

      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )
      expect( await sendrefer( child, ( req ) => addcredentials( child, req, wrong ) ) ).to.deep.equal( [ 403 ] )
      expect( await sendrefer( child, ( req ) => addcredentials( child, req ) ) ).to.deep.equal( [ 202 ] )

      expect( counts.lookups ).to.equal( 3 )
      expect( seen.referred ).to.equal( 1 )

      await c.hangup()
      child._onhangup( "wire" )
    } )
  } )

  /*
  SIP-344. A REFER's credentials were checked, but not against the leg they
  came on: any user's, in any realm, passed, and took the leg over - its
  entity, state.authed, and call.auth.start and call.authed for the REFER's
  user. A leg that belongs to a user now takes REFERs signed by that user
  alone, and a REFER never changes a leg's entity. A leg that belongs to
  nobody still takes on the user who signs its REFER, as before.
  */
  describe( "a REFER is signed by its leg's own user", function() {

    /* the second leg is bob's, as a leg dialled to a user's phones is */
    const bobs = () => ( { "entity": { "uri": "bob@dummy.com", "display": "Bob" } } )

    /**
     * REFER #1 with no credentials, for its challenge, then REFER #2 signed
     * by user@realm. Resolves to REFER #2's responses.
     * @param { object } child
     * @param { string } user
     * @param { string } realm
     */
    async function challengedthensigned( child, user, realm ) {
      const first = refer( "sip:alice@atlanta.example.com" )
      const second = refer( "sip:alice@atlanta.example.com" )

      await child._dialog.callbacks.refer( first.req, first.res )
      expect( first.sent ).to.deep.equal( [ 407 ] )

      signas( child._auth, second.req, user, realm )
      await child._dialog.callbacks.refer( second.req, second.res )
      return second.sent
    }

    const others = [
      { "who": "another user in the leg's realm", "user": "alice", "realm": "dummy.com" },
      { "who": "the leg's username in another realm", "user": "bob", "realm": "elsewhere.com" }
    ]

    for( const { who, user, realm } of others ) {
      it( `a REFER signed by ${who} is answered 403 without a lookup, and the leg keeps its entity`, async function() {
        const { c, child, seen, counts } = await twolegscounted( bobs() )
        const entity = child._entity

        expect( await challengedthensigned( child, user, realm ) ).to.deep.equal( [ 403 ] )

        expect( counts.lookups ).to.equal( 0 )
        expect( seen.failed ).to.equal( 1 )
        expect( seen.authstarts ).to.equal( 0 )
        expect( seen.authed ).to.equal( 0 )
        expect( child._entity ).to.equal( entity )
        expect( child._entity.uri ).to.equal( "bob@dummy.com" )
        stillup( c, child, seen )

        await c.hangup()
      } )
    }

    it( "a REFER signed by the leg's own user transfers, and the leg keeps its entity as it was", async function() {
      const { c, child, seen, counts } = await twolegscounted( bobs() )
      const entity = child._entity

      expect( await challengedthensigned( child, "bob", "dummy.com" ) ).to.deep.equal( [ 202 ] )

      expect( counts.lookups ).to.equal( 1 )
      expect( seen.authed ).to.equal( 1 )
      expect( seen.referred ).to.equal( 1 )
      expect( child._entity ).to.equal( entity )
      expect( child._entity.display ).to.equal( "Bob" )

      await c.hangup()
      child._onhangup( "wire" )
    } )

    /**
     * The calls of an attended transfer, in call.js's terms: a_1 - b_1 and
     * b_2 - c_1, b_1 and b_2 the phone's. b_2 belongs to nobody until its
     * REFER is signed.
     * @param { object } [ b_1entity ] - b_1's, if it has one
     */
    async function attended( b_1entity ) {
      const srfscenario = new srf.srfscenario( options )

      const b_1 = await new Promise( ( resolve ) => {
        srfscenario.oncall( async ( call ) => { resolve( call ) } )
        srfscenario.inbound()
      } )
      if( b_1entity ) b_1.entity = b_1entity

      const a_1 = await b_1.newuac( { "contact": "1000@dummy" } )

      const b_2 = await new Promise( ( resolve ) => {
        srfscenario.oncall( async ( call ) => { resolve( call ) } )
        srfscenario.inbound()
      } )
      await b_2.answer()
      const c_1 = await b_2.newuac( { "contact": "1001@dummy" } )

      const callid = b_1.sip.callid
      const totag = b_1.sip.tags.local
      const fromtag = b_1.sip.tags.remote
      const referto = `sip:1000@dummy.com?Replaces=${callid}%3Bto-tag%3D${totag}%3Bfrom-tag%3D${fromtag}`

      return { a_1, b_1, b_2, c_1, referto }
    }

    const notbobs = [
      { "whose": "another user's", "entity": { "uri": "alice@dummy.com" } },
      { "whose": "nobody's", "entity": undefined }
    ]

    for( const { whose, entity } of notbobs ) {
      it( `an attended transfer whose Replaces names ${whose} call is answered 403, and nothing is transferred`, async function() {
        const { a_1, b_1, b_2, c_1, referto } = await attended( entity )

        const { second } = await challengedrefer( b_2, referto )

        /* bob signed it, and b_2 is now bob's */
        expect( b_2._entity.uri ).to.equal( "bob@dummy.com" )
        expect( second.sent ).to.deep.equal( [ 403 ] )
        expect( a_1.state.refered ).to.be.false
        expect( b_1.destroyedcancelledorhungup ).to.not.be.ok
        expect( b_2.destroyedcancelledorhungup ).to.not.be.ok

        await b_1.hangup()
        await b_2.hangup()
        await a_1.hangup()
        await c_1.hangup()
      } )
    }
  } )

  /*
  SIP-346. A userlookup that throws, as #authrefer waits on it, was caught
  by the REFER handler and logged: the REFER got no final response, and
  the phone retransmitted it until its transaction timed out.
  */
  it( "a REFER whose user lookup throws is answered 500, and the call stays up", async function() {
    const { c, child, seen } = await twolegscounted( {}, async () => {
      throw new Error( "user database unavailable" )
    } )

    const only = refer( "sip:alice@atlanta.example.com" )
    addcredentials( child, only.req )
    await child._dialog.callbacks.refer( only.req, only.res )

    expect( only.sent ).to.deep.equal( [ 500 ] )
    expect( seen.authed ).to.equal( 0 )
    stillup( c, child, seen )

    await c.hangup()
  } )
} )
