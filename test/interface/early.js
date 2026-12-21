

const { v4: uuidv4 } = require( "uuid" )
const expect = require( "chai" ).expect
const callmanager = require( "../../index.js" )
const srf = require( "../mock/srf.js" )

const projectrtpmessage = require( "@babblevoice/projectrtp/lib/message.js" )
const net = require( "net" )

const clearcallmanager = require( "../../lib/callmanager.js" )._clear

describe( "call early", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  beforeEach( function() {
    clearcallmanager()
  } )

  it( "Create call and send 183 - early basic prtp - listen mode", async () => {

    /*
    Phone                 BV                   Gateway
    |---------INVITE------>|                      |(1)
    |                      |---------INVITE------>|(2)
    |                      |<--------183 (w-sdp)--|(3)
    |<--------183 (w-sdp)--|                      |(4)

    Phone RTP: 192.168.0.200:18540
    BV RTP: 192.168.0.141
    Gateway RTP: 192.168.0.160:21000
    */

    /* Setup the mock RTP server */ 
    const srfscenario = new srf.srfscenario()
    const rtpserver = await callmanager.projectrtp.proxy.listen()

    const connection = net.createConnection( 9002, "127.0.0.1" )
      .on( "error", ( e ) => {
        console.error( e )
      } )

    connection.on( "connect", () => {
      /* announce our node */
      connection.write( projectrtpmessage.createmessage( {"status":{"channel":{"available":5000,"current":0},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}} ) )
    } )

    let mixing
    const messagestate = projectrtpmessage.newstate()
    const channelmessages = []
    let opencount = 0

    let ourclosepromise
    const closepromise = new Promise( resolve => ourclosepromise = resolve )
    
    connection.on( "data", ( data ) => {
      projectrtpmessage.parsemessage( messagestate, data, ( msg ) => {
        try{
          channelmessages.push( msg )
          if( "open" === msg.channel ) {
            if( 0 == opencount ) {
              setTimeout( () => 
                connection.write( 
                  projectrtpmessage.createmessage( 
                    {"local":{"port":10008,"dtls":
                      {"fingerprint":"Some fingerprint","enabled":false},
                    "address":"192.168.0.141"},
                    "id": msg.id, 
                    "uuid": uuidv4(),
                    "action":"open",
                    "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
                    } ) ), 2 )
            } else {
              setTimeout( () => 
                connection.write( 
                  projectrtpmessage.createmessage( 
                    {"local":{"port": 10010,"dtls":
                      {"fingerprint":"Some fingerprint","enabled":false},
                    "address":"192.168.0.141"},
                    "id": msg.id, 
                    "uuid": uuidv4(),
                    "action":"open",
                    "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
                    } ) ), 2 )
            }
            opencount++
          } else if ( "close" === msg.channel ) {
            connection.write( projectrtpmessage.createmessage( {"id": msg.id,"uuid":msg.uuid,"action":"close","reason":"requested","stats":{"in":{"mos":4.5,"count":586,"dropped":0,"skip":0},"out":{"count":303,"skip":0},"tick":{"meanus":124,"maxus":508,"count":597}}, "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
            } ) )
            ourclosepromise()
          } else if ( "mix" === msg.channel ) {
            mixing = true
          }
        } catch( e ) {
          console.error( e )
        }
      } )
    } )

    /* ensure we are connected */
    await new Promise( ( resolve ) => setTimeout( () => resolve(), 100 ) )

    srfscenario.oncreateUAC( async ( contact, options, callbacks ) => {

      /* Step 3. This is the mocked gateway message back to our newcall. */
      callbacks.cbProvisional( {
        "status": 183,
        "get": () => { return "INVITE, UPDATE, OPTIONS" },
        "msg": {
          "body": `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.160
t=0 0
m=audio 21000 RTP/AVP 0 101
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=sendrecv`.replace(/(\r\n|\n|\r)/gm, "\r\n")
        }
      } )

      await new Promise( ( resolve ) => setTimeout( () => resolve(), 100 ) )
      throw { "status": 503 }
    } )

    /* Step 1. Phone sends INVITE */
    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    /* Step 4. BV sends 183 back to phone */
    let msgsent, msginfo
    srfscenario.res.onsend( ( c, i ) => {
      msgsent = c
      msginfo = i
    } )


    /* Step 2. New INVITE to the remote Gateway */
    const newcall = await call.newuac( { "contact": "callto" } )
    
    await call._onhangup( "wire" )

    await closepromise
    
    connection.destroy()
    rtpserver.destroy()

    expect( newcall.state.early ).to.be.true
    expect( call.state.early ).to.be.true
    expect( mixing ).to.be.true
    expect( msgsent ).to.equal( 183 )

    expect( channelmessages[ 0 ].channel ).to.equal( "open" )
    expect( channelmessages[ 1 ].channel ).to.equal( "remote" )
    expect( channelmessages[ 1 ].remote.port ).to.equal( 21000 )
    expect( channelmessages[ 1 ].remote.address ).to.equal( "192.168.0.160" )
    expect( channelmessages[ 2 ].channel ).to.equal( "open" )
    expect( channelmessages[ 2 ].remote.port ).to.equal( 18540 )
    expect( channelmessages[ 2 ].remote.address ).to.equal( "192.168.0.200" )
    expect( channelmessages[ 3 ].channel ).to.equal( "mix" )
    expect( channelmessages[ 4 ].channel ).to.equal( "close" )
    expect( channelmessages[ 5 ].channel ).to.equal( "close" )

    expect( msginfo.body ).to.include( "audio 10010 RTP/AVP" )

  } )


  it( "Create call and send 183 - early basic prtp connect mode", async () => {

    /*
    Phone                 BV                   Gateway
    |---------INVITE------>|                      |(1)
    |                      |---------INVITE------>|(2)
    |                      |<--------183 (w-sdp)--|(3)
    |<--------183 (w-sdp)--|                      |(4)

    Phone RTP: 192.168.0.200:18540
    BV RTP: 192.168.0.141
    Gateway RTP: 192.168.0.160:21000
    */

    /* Setup the mock RTP server */ 
    const srfscenario = new srf.srfscenario()
    const rtpserver = callmanager.projectrtp.proxy.addnode( { host: "127.0.0.1", port: 9002 } )

    let ourclosepromise
    const closepromise = new Promise( resolve => ourclosepromise = resolve )

    let connection
    const mockrtp = net.createServer()
    mockrtp.on( "connection", ( c ) => {
      connection = c

      connection.on( "data", ( data ) => {
        projectrtpmessage.parsemessage( messagestate, data, ( msg ) => {
          try{
            channelmessages.push( msg )
            if( "open" === msg.channel ) {
              if( 0 == opencount ) {
                setTimeout( () => 
                  connection.write( 
                    projectrtpmessage.createmessage( 
                      {"local":{"port":10008,"dtls":
                        {"fingerprint":"Some fingerprint","enabled":false},
                      "address":"192.168.0.141"},
                      "id": msg.id, 
                      "uuid": uuidv4(),
                      "action":"open",
                      "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
                      } ) ), 2 )
              } else {
                setTimeout( () => 
                  connection.write( 
                    projectrtpmessage.createmessage( 
                      {"local":{"port": 10010,"dtls":
                        {"fingerprint":"Some fingerprint","enabled":false},
                      "address":"192.168.0.141"},
                      "id": msg.id, 
                      "uuid": uuidv4(),
                      "action":"open",
                      "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
                      } ) ), 2 )
              }
              opencount++
            } else if ( "close" === msg.channel ) {
              connection.write( projectrtpmessage.createmessage( {"id": msg.id,"uuid":msg.uuid,"action":"close","reason":"requested","stats":{"in":{"mos":4.5,"count":586,"dropped":0,"skip":0},"out":{"count":303,"skip":0},"tick":{"meanus":124,"maxus":508,"count":597}}, "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
              } ) )
              ourclosepromise()
            } else if ( "mix" === msg.channel ) {
              mixing = true
            }
          } catch( e ) {
            console.error( e )
          }
        } )
      } )
    } )

    await new Promise( resolve => mockrtp.listen( 9002, resolve ) )

    let mixing
    const messagestate = projectrtpmessage.newstate()
    const channelmessages = []
    let opencount = 0

    /* ensure we are connected */
    await new Promise( ( resolve ) => setTimeout( () => resolve(), 100 ) )

    srfscenario.oncreateUAC( async ( contact, options, callbacks ) => {

      /* Step 3. This is the mocked gateway message back to our newcall. */
      callbacks.cbProvisional( {
        "status": 183,
        "get": () => { return "INVITE, UPDATE, OPTIONS" },
        "msg": {
          "body": `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.160
t=0 0
m=audio 21000 RTP/AVP 0 101
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=sendrecv`.replace(/(\r\n|\n|\r)/gm, "\r\n")
        }
      } )

      await new Promise( ( resolve ) => setTimeout( () => resolve(), 100 ) )
      throw { "status": 503 }
    } )

    /* Step 1. Phone sends INVITE */
    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound()
    } )

    /* Step 4. BV sends 183 back to phone */
    let msgsent, msginfo
    srfscenario.res.onsend( ( c, i ) => {
      msgsent = c
      msginfo = i
    } )


    /* Step 2. New INVITE to the remote Gateway */
    const newcall = await call.newuac( { "contact": "callto" } )
    
    await call._onhangup( "wire" )

    await closepromise 

    expect( newcall.state.early ).to.be.true
    expect( call.state.early ).to.be.true
    expect( mixing ).to.be.true
    expect( msgsent ).to.equal( 183 )

    expect( channelmessages[ 0 ].channel ).to.equal( "open" )
    expect( channelmessages[ 1 ].channel ).to.equal( "remote" )
    expect( channelmessages[ 1 ].remote.port ).to.equal( 21000 )
    expect( channelmessages[ 1 ].remote.address ).to.equal( "192.168.0.160" )
    expect( channelmessages[ 2 ].channel ).to.equal( "open" )
    expect( channelmessages[ 2 ].remote.port ).to.equal( 18540 )
    expect( channelmessages[ 2 ].remote.address ).to.equal( "192.168.0.200" )
    expect( channelmessages[ 3 ].channel ).to.equal( "mix" )
    expect( channelmessages[ 4 ].channel ).to.equal( "close" )
    expect( channelmessages[ 5 ].channel ).to.equal( "close" )

    expect( msginfo.body ).to.include( "audio 10010 RTP/AVP" )

    connection.destroy()
    mockrtp.close()
    rtpserver.destroy()
  } )

  it( "Create call and send 183 - early - SAVPF", async () => {

    /*
    Phone (SAVPF)         BV                   Gateway
    |---------INVITE------>|                      |(1)
    |                      |---------INVITE------>|(2)
    |                      |<--------183 (w-sdp)--|(3)
    |<--------183 (w-sdp)--|                      |(4)
    */

    /* Setup the mock RTP server */ 
    const srfscenario = new srf.srfscenario( { savpf: true } )
    const rtpserver = await callmanager.projectrtp.proxy.listen()

    const connection = net.createConnection( 9002, "127.0.0.1" )
      .on( "error", ( e ) => {
        console.error( e )
      } )

    connection.on( "connect", () => {
      /* announce our node */
      connection.write( projectrtpmessage.createmessage( {"status":{"channel":{"available":5000,"current":0},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}} ) )
    } )

    let mixing
    const messagestate = projectrtpmessage.newstate()
    const channelmessages = []
    let opencount = 0

    let ourclosepromise
    const closepromise = new Promise( resolve => ourclosepromise = resolve )
    
    connection.on( "data", ( data ) => {
      projectrtpmessage.parsemessage( messagestate, data, ( msg ) => {
        try{
          channelmessages.push( msg )
          if( "open" === msg.channel ) {
            if( 0 == opencount ) {
              setTimeout( () => 
                connection.write( 
                  projectrtpmessage.createmessage( 
                    {"local":{"port":10008,"dtls":
                      {"fingerprint":"Some fingerprint","enabled":false},
                    "address":"192.168.0.141"},
                    "id": msg.id, 
                    "uuid": uuidv4(),
                    "action":"open",
                    "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
                    } ) ), 2 )
            } else {
              setTimeout( () => 
                connection.write( 
                  projectrtpmessage.createmessage( 
                    {"local":{"port": 10010,"dtls":
                      {"fingerprint":"Some fingerprint","enabled":false},
                    "address":"192.168.0.141"},
                    "id": msg.id, 
                    "uuid": uuidv4(),
                    "action":"open",
                    "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
                    } ) ), 2 )
            }
            opencount++
          } else if ( "close" === msg.channel ) {
            connection.write( projectrtpmessage.createmessage( {"id": msg.id,"uuid":msg.uuid,"action":"close","reason":"requested","stats":{"in":{"mos":4.5,"count":586,"dropped":0,"skip":0},"out":{"count":303,"skip":0},"tick":{"meanus":124,"maxus":508,"count":597}}, "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}}))
            ourclosepromise()
          } else if ( "mix" === msg.channel ) {
            mixing = true
          }
        } catch( e ) {
          console.error( e )
        }
      } )
    } )

    /* ensure we are connected */
    await new Promise( ( resolve ) => setTimeout( () => resolve(), 100 ) )

    srfscenario.oncreateUAC( async ( contact, options, callbacks ) => {

      /* Step 3. This is the mocked gateway message back to our newcall. */
      callbacks.cbProvisional( {
        "status": 183,
        "msg": {
          "body": `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.141
t=0 0
m=audio 20000 RTP/AVP 0 101
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=sendrecv`.replace(/(\r\n|\n|\r)/gm, "\r\n")
        }
      } )

      await new Promise( ( resolve ) => setTimeout( () => resolve(), 100 ) )
      throw { "status": 503 }
    } )

    /* Step 1. Phone sends INVITE */
    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )

      const req = new srf.req( { savpf: true } )
      req.setparsedheader( "contact", [ {
        name: undefined,
        uri: "sip:u3s2etdo@pc3lfsq1oh86.invalid;transport=ws;ob",
        params: {}
      }
      ] )

      srfscenario.inbound( req )
    } )

    /* Step 4. BV sends 183 back to phone */
    let msgsent, msginfo
    srfscenario.res.onsend( ( c, i ) => {
      msgsent = c
      msginfo = i
    } )


    /* Step 2. New INVITE to the remote Gateway */
    const newcall = await call.newuac( { "contact": "callto" } )
    
    await call._onhangup( "wire" )
    await closepromise

    expect( newcall.state.early ).to.be.true
    expect( call.state.early ).to.be.true
    expect( mixing ).to.be.true
    expect( msgsent ).to.equal( 183 )

    expect( channelmessages[ 0 ].channel ).to.equal( "open" )
    expect( channelmessages[ 1 ].channel ).to.equal( "remote" )
    expect( channelmessages[ 1 ].remote.port ).to.equal( 20000 )
    expect( channelmessages[ 1 ].remote.address ).to.equal( "192.168.0.141" )
    expect( channelmessages[ 2 ].channel ).to.equal( "open" )
    expect( channelmessages[ 2 ].remote.port ).to.equal( 48356 )
    expect( channelmessages[ 3 ].channel ).to.equal( "mix" )
    expect( channelmessages[ 4 ].channel ).to.equal( "close" )
    expect( channelmessages[ 5 ].channel ).to.equal( "close" )

    expect( msginfo.body ).to.include( "UDP/TLS/RTP/SAVPF" )

    connection.destroy()
    rtpserver.destroy()
  } )


  it( "Create call and send 183 - early - SAVPF and 200 ok", async () => {

    /**
     * Markdown - mermaid
       sequenceDiagram
        participant Phone
        participant babble
        participant Gateway

        Phone->>babble: INVITE (1)
        babble->>Gateway: INVITE (2)
        Gateway->>babble: 183 w-sdp (3)
        babble->>Phone: 183 w-sdp (4)
        Gateway->>babble: Ok w-sdp (200)(5)
        babble->>Phone: Ok w-sdp (200) (6)
     */

    /* Setup the mock RTP server */ 
    const srfscenario = new srf.srfscenario( { savpf: true } )
    const rtpserver = await callmanager.projectrtp.proxy.listen()

    const connection = net.createConnection( 9002, "127.0.0.1" )
      .on( "error", ( e ) => {
        console.error( e )
      } )

    connection.on( "connect", () => {
      /* announce our node */
      connection.write( projectrtpmessage.createmessage( {"status":{"channel":{"available":5000,"current":0},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}} ) )
    } )

    let mixing
    const messagestate = projectrtpmessage.newstate()
    const channelmessages = []
    let opencount = 0

    let ourclosepromise
    const closepromise = new Promise( resolve => ourclosepromise = resolve )
    
    connection.on( "data", ( data ) => {
      projectrtpmessage.parsemessage( messagestate, data, ( msg ) => {
        try{
          channelmessages.push( msg )
          if( "open" === msg.channel ) {
            if( 0 == opencount ) {
              setTimeout( () => 
                connection.write( 
                  projectrtpmessage.createmessage( 
                    {"local":{"port":10008,"dtls":
                      {"fingerprint":"Some fingerprint","enabled":false},
                    "address":"192.168.0.141"},
                    "id": msg.id, 
                    "uuid": uuidv4(),
                    "action":"open",
                    "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
                    } ) ), 2 )
            } else {
              setTimeout( () => 
                connection.write( 
                  projectrtpmessage.createmessage( 
                    {"local":{"port": 10010,"dtls":
                      {"fingerprint":"Some fingerprint","enabled":false},
                    "address":"192.168.0.141"},
                    "id": msg.id, 
                    "uuid": uuidv4(),
                    "action":"open",
                    "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}
                    } ) ), 2 )
            }
            opencount++
          } else if ( "close" === msg.channel ) {
            connection.write( projectrtpmessage.createmessage( {"id": msg.id,"uuid":msg.uuid,"action":"close","reason":"requested","stats":{"in":{"mos":4.5,"count":586,"dropped":0,"skip":0},"out":{"count":303,"skip":0},"tick":{"meanus":124,"maxus":508,"count":597}}, "status":{"channel":{"available":4995,"current":5},"workercount":12,"instance":"ca0ef6a9-9174-444d-bdeb-4c9eb54d4566"}} ) )
            ourclosepromise()
          } else if ( "mix" === msg.channel ) {
            mixing = true
          }
        } catch( e ) {
          console.error( e )
        }
      } )
    } )

    /* ensure we are connected */
    await new Promise( ( resolve ) => setTimeout( () => resolve(), 100 ) )

    const req = new srf.req( { savpf: true } )
    req.setparsedheader( "contact", [ {
      name: undefined,
      uri: "sip:u3s2etdo@pc3lfsq1oh86.invalid;transport=ws;ob",
      params: {}
    }
    ] )

    srfscenario.oncreateUAC( async ( contact, options, callbacks ) => {

      /* Step 3. This is the mocked gateway message back to our newcall. */
      callbacks.cbProvisional( {
        "status": 183,
        "msg": {
          "body": `v=0
o=- 1608235282228 0 IN IP4 127.0.0.1
s=
c=IN IP4 192.168.0.141
t=0 0
m=audio 20000 RTP/AVP 0 101
a=rtpmap:101 telephone-event/8000
a=fmtp:101 0-16
a=sendrecv`.replace(/(\r\n|\n|\r)/gm, "\r\n")
        }
      } )

      await new Promise( ( resolve ) => setTimeout( () => resolve(), 100 ) )
      return new srf.dialog( req )
    } )

    /* Step 1. Phone sends INVITE */
    const call = await new Promise( ( resolve ) => {
      srfscenario.oncall( async ( call ) => { resolve( call ) } )
      srfscenario.inbound( req )
    } )

    /* Step 4. BV sends 183 back to phone */
    let msgsent, msginfo
    srfscenario.res.onsend( ( c, i ) => {
      msgsent = c
      msginfo = i
    } )


    /* Step 2. New INVITE to the remote Gateway */
    const newcall = await call.newuac( { "contact": "callto" } )
    
    await new Promise( ( resolve ) => setTimeout( () => resolve(), 500 ) )
    await call._onhangup( "wire" )
    await closepromise

    connection.destroy()
    rtpserver.destroy()
    
    expect( newcall.state.early ).to.be.true
    expect( call.state.early ).to.be.true
    expect( mixing ).to.be.true
    expect( msgsent ).to.equal( 183 )

    expect( channelmessages[ 0 ].channel ).to.equal( "open" )
    expect( channelmessages[ 1 ].channel ).to.equal( "remote" )
    expect( channelmessages[ 1 ].remote.port ).to.equal( 20000 )
    expect( channelmessages[ 2 ].channel ).to.equal( "open" )
    expect( channelmessages[ 2 ].remote.port ).to.equal( 48356 )
    expect( channelmessages[ 2 ].remote.address ).to.equal( "82.19.206.102" )
    expect( channelmessages[ 3 ].channel ).to.equal( "mix" )
    /* with 183 we now get a second duplicate mix - this could be tidied but it is safe */
    expect( channelmessages[ 6 ].channel ).to.equal( "mix" )
    expect( channelmessages[ 7 ].channel ).to.equal( "close" )
    expect( channelmessages[ 8 ].channel ).to.equal( "close" )

    expect( msginfo.body ).to.include( "UDP/TLS/RTP/SAVPF" )

  } )

} )

/*
SIP-315. The far end's 183 is handled (call._onearly) alongside the INVITE,
and either call can hang up, or have its channel closed, while that runs:
the leg's ring timer, the caller's CANCEL, the media node. Each of these
used to end in a TypeError reading channels.audio, reported unhandled and
then thrown out of newuac - the caller was hung up with a 500, and a far end
answering after it had a dialog nobody ended.

SIP-325. An audio channel that finishes opening after its call has hung up
arrived after _onhangup had closed the channels it knew of, and was never
closed.

These run on the in-process projectrtp (root hooks in test/interface/call.js).
*/

const hangupcodes = callmanager.hangupcodes
const projectrtp = callmanager.projectrtp
const callstore = require( "../../lib/store.js" )
/* call.newuac: a call dialled on its own, with no parent */
const callmodule = require( "../../lib/call.js" )

/**
 * @param { number } ms
 * @returns { Promise }
 */
function sleep( ms ) {
  return new Promise( ( resolve ) => setTimeout( resolve, ms ) )
}

/**
 * The far end's 183 Session Progress, with SDP.
 * @returns { object }
 */
function progress() {
  return {
    "status": 183,
    "get": () => "INVITE, UPDATE, OPTIONS",
    "msg": {
      "body": [
        "v=0",
        "o=- 1608235282228 0 IN IP4 127.0.0.1",
        "s=-",
        "c=IN IP4 127.0.0.1",
        "t=0 0",
        "m=audio 21000 RTP/AVP 0 101",
        "a=rtpmap:101 telephone-event/8000",
        "a=fmtp:101 0-16",
        "a=sendrecv"
      ].join( "\r\n" ) + "\r\n"
    }
  }
}

/**
 * Run test with a record of every channel opened, and whether it was
 * closed, and of every rejection left unhandled. A channel opened from
 * another (chan.openchannel) is bound to projectrtp.openchannel as it is
 * created, so this sees those too.
 * @param { function( { opened: Array< { closed: boolean } >, unhandled: Array } ): Promise } test
 * @returns { Promise }
 */
async function watched( test ) {
  const opened = []
  const unhandled = []
  const onunhandled = ( e ) => unhandled.push( e )
  const realopen = projectrtp.openchannel

  projectrtp.openchannel = async function( ...args ) {
    const chan = await realopen.apply( this, args )
    if( chan ) {
      const entry = { "closed": false }
      opened.push( entry )
      const realclose = chan.close
      chan.close = ( ...a ) => {
        entry.closed = true
        return realclose( ...a )
      }
    }
    return chan
  }
  process.on( "unhandledRejection", onunhandled )

  try {
    await test( { opened, unhandled } )
  } finally {
    process.off( "unhandledRejection", onunhandled )
    // eslint-disable-next-line require-atomic-updates
    projectrtp.openchannel = realopen
  }
}

/**
 * An inbound call (the caller), and every response sent to it.
 * @param { object } srfscenario
 * @returns { Promise< { caller: object, sent: Array< number > } > }
 */
async function inbound( srfscenario ) {
  const caller = await new Promise( ( resolve ) => {
    srfscenario.oncall( async ( c ) => resolve( c ) )
    srfscenario.inbound()
  } )

  const sent = []
  srfscenario.res.onsend( ( code ) => sent.push( code ) )
  return { caller, sent }
}

/**
 * Hold back the first channel opened through owner[ name ] once it has
 * opened, until release(): the call it is for can then hang up while it is
 * "still opening". Later opens are not held.
 * @param { object } owner - projectrtp, or a channel (chan.openchannel)
 * @param { string } name - the open function's name on owner
 * @returns { { opening: Promise, release: function } } opening resolves as the channel is held
 */
function holdopen( owner, name ) {
  let release
  const gate = new Promise( ( resolve ) => release = resolve )
  let held
  const opening = new Promise( ( resolve ) => held = resolve )

  const open = owner[ name ]
  owner[ name ] = async function( ...args ) {
    const chan = await open.apply( this, args )
    held()
    await gate
    return chan
  }
  return { opening, release }
}

describe( "call early - a 183 as a call hangs up", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  beforeEach( function() {
    clearcallmanager()
  } )

  /* the ways a leg goes as its 183 is handled */
  const leggoes = [ {
    "how": "hung up by its ring timer as its 183 arrives",
    "go": ( leg ) => leg.hangup( hangupcodes.REQUEST_TIMEOUT ),
    "whileopening": false
  }, {
    "how": "hung up by its ring timer while the caller's early channel opens",
    "go": ( leg ) => leg.hangup( hangupcodes.REQUEST_TIMEOUT ),
    "whileopening": true
  }, {
    /* the media node closes its channel under it (#handlechannelevclose),
       and the caller's early answer then finds no channel to mix: "Cannot
       read properties of undefined (reading 'mix')", as seen in production */
    "how": "with its channel closed by the media node while the caller's early channel opens",
    "go": ( leg ) => leg.channels.audio.close(),
    "whileopening": true
  } ]

  for( const { how, go, whileopening } of leggoes ) {
    it( `a leg ${how}: newuac resolves, the caller stays up and no channel is left open`, async function() {

      /*
      Phone                 BV                   Gateway
      |---------INVITE------>|                      |
      |                      |---------INVITE------>|
      |                      |<--------183 (w-sdp)--|
      |                      |   (the leg goes)     |
      |                      |---------CANCEL------>|
      |                      |<--------487----------|
      */

      await watched( async ( { opened, unhandled } ) => {
        const srfscenario = new srf.srfscenario()
        const { caller, sent } = await inbound( srfscenario )

        let leg
        srfscenario.oncreateUAC( async ( contact, options, callbacks ) => {
          if( whileopening ) {
            /* the caller's early channel is opened from the leg's
               (#openrelatedchannel): the leg goes, and its channel's close
               event is handled, before that open returns */
            const realopen = leg.channels.audio.openchannel
            leg.channels.audio.openchannel = async ( ...args ) => {
              const chan = await realopen( ...args )
              go( leg )
              for( let i = 0; 100 > i && leg.channels.audio; i++ ) await sleep( 5 )
              return chan
            }
            callbacks.cbProvisional( progress() )
          } else {
            callbacks.cbProvisional( progress() )
            go( leg )
          }
          await sleep( 100 )
          throw { "status": 487 }
        } )

        const result = await caller.newuac( { "contact": "callto" }, { "early": ( c ) => leg = c } )
        await sleep( 50 )

        expect( unhandled ).to.have.lengthOf( 0 )
        expect( result ).to.equal( leg )
        expect( leg.destroyedcancelledorhungup ).to.be.true

        /* the caller is left to its owner: no 500, and no early media from a
           leg that has gone */
        expect( caller.destroyedcancelledorhungup ).to.be.false
        expect( sent ).to.not.include( 500 )
        expect( sent ).to.not.include( 183 )

        await caller.hangup()
        await sleep( 50 )

        expect( opened.length ).to.be.above( 0 )
        expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
        expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
      } )
    } )
  }

  it( "the caller cancels while its early channel opens: the channel that arrives afterwards is closed, not kept", async function() {

    /*
    Phone                 BV                   Gateway
    |---------INVITE------>|                      |
    |                      |---------INVITE------>|
    |                      |<--------183 (w-sdp)--|
    |                      | (caller's channel    |
    |---------CANCEL------>|  still opening)      |
    |                      |---------CANCEL------>|
    |                      |<--------487----------|
    */

    await watched( async ( { opened, unhandled } ) => {
      const srfscenario = new srf.srfscenario()
      const { caller, sent } = await inbound( srfscenario )

      let release
      const gate = new Promise( ( resolve ) => release = resolve )
      let reached
      const waiting = new Promise( ( resolve ) => reached = resolve )

      let leg
      srfscenario.oncreateUAC( async ( contact, options, callbacks ) => {
        /* the caller's channel is opened from the leg's (#openrelatedchannel):
           hold it back until the caller has gone */
        const realopen = leg.channels.audio.openchannel
        leg.channels.audio.openchannel = async ( ...args ) => {
          const chan = await realopen( ...args )
          reached()
          await gate
          return chan
        }

        callbacks.cbProvisional( progress() )
        await waiting

        caller._oncanceled()
        await caller.waitforhangup()
        release()

        await sleep( 50 )
        throw { "status": 487 }
      } )

      await caller.newuac( { "contact": "callto" }, { "early": ( c ) => leg = c } )
      await sleep( 50 )

      expect( unhandled ).to.have.lengthOf( 0 )
      expect( caller.state.cleaned ).to.be.true
      expect( leg.state.cleaned ).to.be.true
      expect( sent ).to.not.include( 500 )
      expect( sent ).to.not.include( 183 )

      /* the leg's and the caller's late one */
      expect( opened ).to.have.lengthOf( 2 )
      expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
      expect( caller.channels.audio ).to.be.undefined
      expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
    } )
  } )

  it( "a hung-up caller is not answered early: no channel is opened for it", async function() {

    await watched( async ( { opened, unhandled } ) => {
      const srfscenario = new srf.srfscenario()
      const { caller, sent } = await inbound( srfscenario )

      let leg
      srfscenario.oncreateUAC( async ( contact, options, callbacks ) => {
        /* we hang the caller up (not the wire: its leg is left to us) just
           before the far end's 183 is handled */
        await caller.hangup( hangupcodes.NORMAL_CLEARING )
        callbacks.cbProvisional( progress() )
        await sleep( 50 )
        throw { "status": 487 }
      } )

      await caller.newuac( { "contact": "callto" }, { "early": ( c ) => leg = c } )
      await sleep( 50 )

      expect( unhandled ).to.have.lengthOf( 0 )
      expect( sent ).to.not.include( 183 )
      expect( caller.channels.audio ).to.be.undefined
      /* the leg's channel only */
      expect( opened ).to.have.lengthOf( 1 )

      await leg.hangup()
      await sleep( 50 )
      expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
    } )
  } )

  it( "the far end answers a leg whose early media failed: the leg is hung up and the dialog ended", async function() {

    /*
    Phone                 BV                   Gateway
    |---------INVITE------>|                      |
    |                      |---------INVITE------>|
    |                      |<--------183 (w-sdp)--|
    |                      |  (mix fails)         |
    |                      |---------CANCEL------>|
    |                      |<--------200----------| (before drachtio saw the CANCEL)
    |                      |---------BYE--------->|

    (When our CANCEL reaches drachtio first, drachtio-server sends the ACK
    and BYE itself; the mock srf has no such server, so this is the case
    where the BYE is ours.)
    */

    await watched( async ( { opened, unhandled } ) => {
      const srfscenario = new srf.srfscenario()
      const { caller, sent } = await inbound( srfscenario )

      let leg
      let dialogended = false
      srfscenario.oncreateUAC( async ( contact, options, callbacks ) => {
        leg.channels.audio.mix = async () => { throw new Error( "mix failed" ) }
        callbacks.cbProvisional( progress() )
        await sleep( 50 )

        const dialog = new srf.dialog()
        dialog.on( "destroy", () => dialogended = true )
        return dialog
      } )

      let failed = false
      const result = await caller.newuac( { "contact": "callto" }, {
        "early": ( c ) => leg = c,
        "fail": () => failed = true
      } )
      await sleep( 50 )

      expect( unhandled ).to.have.lengthOf( 0 )
      expect( result ).to.equal( leg )
      expect( failed ).to.be.true
      expect( leg.hangup_cause.reason ).to.equal( "SERVER_ERROR" )
      expect( leg.established ).to.be.false
      expect( leg._dialog ).to.be.undefined
      expect( dialogended ).to.be.true

      /* the caller was never told of early media, and is left to its owner */
      expect( caller.destroyedcancelledorhungup ).to.be.false
      expect( sent ).to.not.include( 183 )
      expect( sent ).to.not.include( 500 )

      await caller.hangup()
      await sleep( 50 )

      expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
      expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
    } )
  } )
} )

describe( "newuac - a leg hung up while its channel opens", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  beforeEach( function() {
    clearcallmanager()
  } )

  it( "the caller cancels as its leg is created: the leg's channel that arrives afterwards is closed, and no INVITE is sent", async function() {

    await watched( async ( { opened, unhandled } ) => {
      const srfscenario = new srf.srfscenario()
      const { caller } = await inbound( srfscenario )

      /* hold the leg's channel back until the caller (and so the leg) has gone */
      const { opening, release } = holdopen( projectrtp, "openchannel" )

      let failed = false
      const newuacdone = caller.newuac( { "contact": "callto" }, { "fail": () => failed = true } )

      await opening
      caller._oncanceled()
      await caller.waitforhangup()
      release()

      const leg = await newuacdone
      await sleep( 50 )

      expect( unhandled ).to.have.lengthOf( 0 )
      expect( failed ).to.be.true
      expect( leg.state.cleaned ).to.be.true
      expect( leg.channels.audio ).to.be.undefined
      expect( srfscenario.options.srf._createuaccount ).to.equal( 0 )

      expect( opened ).to.have.lengthOf( 1 )
      expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
      expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
    } )
  } )

  it( "the caller cancels before the far end answers, and its 200 comes all the same: the dialog is ended, and newuac does not wait for the far end to answer our BYE", async function() {

    await watched( async ( { opened, unhandled } ) => {
      const srfscenario = new srf.srfscenario()
      const { caller } = await inbound( srfscenario )

      let ended = false
      srfscenario.oncreateUAC( async () => {
        caller._oncanceled()
        await caller.waitforhangup()

        const dialog = new srf.dialog()
        /* srf resolves destroy() once our BYE is answered: never, here */
        dialog.destroy = () => {
          ended = true
          return new Promise( () => {} )
        }
        return dialog
      } )

      let failed = false
      const newuacdone = caller.newuac( { "contact": "callto" }, { "fail": () => failed = true } )
      const leg = await Promise.race( [ newuacdone, sleep( 500 ) ] )

      expect( leg ).to.be.an( "object" )
      expect( unhandled ).to.have.lengthOf( 0 )
      expect( ended ).to.be.true
      expect( failed ).to.be.true
      expect( leg.state.cleaned ).to.be.true

      await sleep( 20 )
      expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
      expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
    } )
  } )
} )

describe( "late negotiation - a leg that ends before its ACK", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  beforeEach( function() {
    clearcallmanager()
  } )

  /**
   * Have the far end answer our late-offer INVITE with offer in its 200, as
   * drachtio resolves a noAck INVITE: the 200, and an ack() that sends our
   * answer and only then gives us the dialog. Before it there is no dialog,
   * and nothing to destroy.
   * @param { object } srfscenario
   * @param { string } offer
   * @param { object } [ hooks ]
   * @param { function(): Promise } [ hooks.before ] - run as our INVITE goes, before the far end answers
   * @param { Promise } [ hooks.acked ] - each ack() gives us the dialog only once this resolves
   * @param { Promise } [ hooks.byeanswered ] - the far end answers our BYE (destroy() resolves) only once this resolves
   * @returns { { acks: Array< string >, ended: boolean } } - our ACKs' bodies, and whether we sent the BYE
   */
  function answerslate( srfscenario, offer, { before, acked, byeanswered } = {} ) {
    const far = { "acks": [], "ended": false }
    const dialog = new srf.dialog()
    const destroy = dialog.destroy.bind( dialog )
    dialog.destroy = async ( ...a ) => {
      far.ended = true
      if( byeanswered ) await byeanswered
      return destroy( ...a )
    }

    srfscenario.oncreateUAC( async () => {
      if( before ) await before()
      return {
        "sdp": offer,
        "res": { "msg": { "body": offer }, "get": () => undefined, "getParsedHeader": () => undefined },
        "ack": async ( sdp ) => {
          far.acks.push( sdp )
          if( acked ) await acked
          return dialog
        }
      }
    } )
    return far
  }

  /**
   * Does this answer have m-lines, and decline every one (port 0)?
   * @param { string } sdp
   * @returns { boolean }
   */
  function declinesall( sdp ) {
    const mlines = sdp.split( /\r?\n/ ).filter( ( l ) => l.startsWith( "m=" ) )
    return 0 < mlines.length && mlines.every( ( l ) => "0" === l.split( " " )[ 1 ] )
  }

  /**
   * Count the CANCELs we send (the mock's req is the INVITE we sent).
   * @param { function( { cancels: function(): number } ): Promise } test
   * @returns { Promise }
   */
  async function countingcancels( test ) {
    let cancels = 0
    const cancel = srf.req.prototype.cancel
    srf.req.prototype.cancel = function( ...a ) {
      cancels++
      return cancel.apply( this, a )
    }
    try {
      await test( { "cancels": () => cancels } )
    } finally {
      // eslint-disable-next-line require-atomic-updates
      srf.req.prototype.cancel = cancel
    }
  }

  it( "the caller cancels as the far end answers: the leg's channel is closed, the 200 is ACKed declining the offer and the dialog ended, and the caller is not answered", async function() {

    /*
    Phone                 BV                   Gateway
    |---------INVITE------>|                      |
    |                      |---------INVITE------>| (no SDP)
    |                      |<--------200 (offer)--|
    |                      |  (channel opening)   |
    |---------CANCEL------>|                      |
    |<--------487----------|                      |
    |                      |-----ACK (port 0)---->|
    |                      |---------BYE--------->|
    */

    await watched( async ( { opened, unhandled } ) => {
      const srfscenario = new srf.srfscenario()
      const { caller, sent } = await inbound( srfscenario )
      const far = answerslate( srfscenario, progress().msg.body )

      /* a late leg opens its channel once the 200 is in: hold it back until
         the caller (and so the leg) has gone */
      const { opening, release } = holdopen( projectrtp, "openchannel" )

      const newuacdone = caller.newuac( { "contact": "callto", "late": true } )

      await opening
      caller._oncanceled()
      await caller.waitforhangup()
      release()

      const leg = await newuacdone
      await sleep( 50 )

      expect( unhandled ).to.have.lengthOf( 0 )
      expect( sent ).to.not.include( 200 )

      /* the 200 still gets its ACK, with an answer, and then a BYE */
      expect( far.acks ).to.have.lengthOf( 1 )
      expect( declinesall( far.acks[ 0 ] ) ).to.be.true
      expect( far.ended ).to.be.true

      expect( leg.established ).to.be.false
      expect( leg.state.cleaned ).to.be.true
      expect( leg.channels.audio ).to.be.undefined
      expect( opened ).to.have.lengthOf( 1 )
      expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
      expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
    } )
  } )

  it( "the caller cancels as the far end answers, and the leg's channel arrives before the leg's hangup is over: the 200 is ACKed declining the offer and the dialog ended, with no CANCEL", async function() {

    /*
    Phone                 BV                   Gateway
    |---------INVITE------>|                      |
    |                      |---------INVITE------>| (no SDP)
    |                      |<--------200 (offer)--|
    |                      |  (channel opening)   |
    |---------CANCEL------>|                      |
    |<--------487----------|                      |
    |                      |-----ACK (port 0)---->|
    |                      |---------BYE--------->|

    The leg's hangup was a CANCEL, and the channel could arrive while it was
    still going (here the CANCEL is slow to go): the leg was not yet
    destroyed, so the 200 was ACKed with our answer and the leg answered,
    and nothing then sent the BYE - the far end was left answered with
    nobody there.
    */

    await watched( async ( { opened, unhandled } ) => {
      let cancels = 0
      let cancelgo
      const cancelgate = new Promise( ( resolve ) => cancelgo = resolve )
      const cancel = srf.req.prototype.cancel
      srf.req.prototype.cancel = async function( ...a ) {
        cancels++
        await cancelgate
        return cancel.apply( this, a )
      }

      try {
        const srfscenario = new srf.srfscenario()
        const { caller, sent } = await inbound( srfscenario )
        const far = answerslate( srfscenario, progress().msg.body )

        const { opening, release } = holdopen( projectrtp, "openchannel" )

        let confirmed = false
        const newuacdone = caller.newuac( { "contact": "callto", "late": true }, {
          "confirm": () => confirmed = true
        } )

        await opening
        caller._oncanceled()
        await sleep( 10 )
        release()

        const leg = await newuacdone
        cancelgo()
        await caller.waitforhangup()
        await sleep( 50 )

        expect( unhandled ).to.have.lengthOf( 0 )
        expect( sent ).to.not.include( 200 )

        /* one ACK, declining the offer, then a BYE - and no CANCEL for an
           INVITE that has been answered */
        expect( far.acks ).to.have.lengthOf( 1 )
        expect( declinesall( far.acks[ 0 ] ) ).to.be.true
        expect( far.ended ).to.be.true
        expect( cancels ).to.equal( 0 )

        expect( confirmed ).to.be.false
        expect( leg.established ).to.be.false
        expect( leg.state.cleaned ).to.be.true
        expect( leg.channels.audio ).to.be.undefined
        expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
        expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
      } finally {
        cancelgo()
        // eslint-disable-next-line require-atomic-updates
        srf.req.prototype.cancel = cancel
      }
    } )
  } )

  it( "the caller cancels as the far end answers, and the leg's channel arrives while the ACK declining the offer goes: that is the 200's only ACK", async function() {

    /* the leg's hangup has sent the ACK declining the offer, and is not over
       until it returns: the leg went on to ACK with its answer as well */

    await watched( async ( { opened, unhandled } ) => {
      let ackgo
      const acked = new Promise( ( resolve ) => ackgo = resolve )

      try {
        const srfscenario = new srf.srfscenario()
        const { caller, sent } = await inbound( srfscenario )
        const far = answerslate( srfscenario, progress().msg.body, { acked } )

        const { opening, release } = holdopen( projectrtp, "openchannel" )

        const newuacdone = caller.newuac( { "contact": "callto", "late": true } )

        await opening
        caller._oncanceled()
        await sleep( 10 )
        release()
        await sleep( 10 )
        ackgo()

        const leg = await newuacdone
        await caller.waitforhangup()
        await sleep( 50 )

        expect( unhandled ).to.have.lengthOf( 0 )
        expect( sent ).to.not.include( 200 )

        expect( far.acks ).to.have.lengthOf( 1 )
        expect( declinesall( far.acks[ 0 ] ) ).to.be.true
        expect( far.ended ).to.be.true

        expect( leg.established ).to.be.false
        expect( leg.state.cleaned ).to.be.true
        expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
        expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
      } finally {
        ackgo()
      }
    } )
  } )

  it( "the caller cancels before the far end answers, and its 200 comes all the same: it is ACKed declining the offer and the dialog ended", async function() {

    /*
    Phone                 BV                   Gateway
    |---------INVITE------>|                      |
    |                      |---------INVITE------>| (no SDP)
    |---------CANCEL------>|                      |
    |<--------487----------|                      |
    |                      |---------CANCEL------>|
    |                      |<--------200 (offer)--| (sent before our CANCEL arrived)
    |                      |-----ACK (port 0)---->|
    |                      |---------BYE--------->|

    A late leg's 200 is no dialog until we ACK it (noAck): there was nothing
    to destroy, so it was neither ACKed nor BYEd, and the far end resent it
    until it gave up.
    */

    await watched( async ( { opened, unhandled } ) => {
      const srfscenario = new srf.srfscenario()
      const { caller, sent } = await inbound( srfscenario )
      const far = answerslate( srfscenario, progress().msg.body, {
        "before": async () => {
          caller._oncanceled()
          await caller.waitforhangup()
        }
      } )

      let confirmed = false
      let failed = false
      const leg = await caller.newuac( { "contact": "callto", "late": true }, {
        "confirm": () => confirmed = true,
        "fail": () => failed = true
      } )
      await sleep( 20 )

      expect( unhandled ).to.have.lengthOf( 0 )
      expect( sent ).to.not.include( 200 )

      expect( far.acks ).to.have.lengthOf( 1 )
      expect( declinesall( far.acks[ 0 ] ) ).to.be.true
      expect( far.ended ).to.be.true

      expect( confirmed ).to.be.false
      expect( failed ).to.be.true
      expect( leg.established ).to.be.false
      expect( leg.state.cleaned ).to.be.true
      expect( opened ).to.have.lengthOf( 0 )
      expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
    } )
  } )

  /* offers in the far end's 200 we cannot take */
  const declined = [ {
    "how": "offers no codec we can take",
    "offer": [
      "v=0",
      "o=- 1608235282228 0 IN IP4 127.0.0.1",
      "s=-",
      "c=IN IP4 127.0.0.1",
      "t=0 0",
      "m=audio 21000 RTP/AVP 18",
      "a=rtpmap:18 G729/8000",
      "a=sendrecv"
    ].join( "\r\n" ) + "\r\n",
    "nochannel": false,
    "cause": hangupcodes.INCOMPATIBLE_DESTINATION
  }, {
    "how": "offers a codec we take, but no channel can be opened for it",
    "offer": progress().msg.body,
    "nochannel": true,
    "cause": hangupcodes.SERVER_ERROR
  } ]

  for( const { how, offer, nochannel, cause } of declined ) {
    it( `the far end's 200 ${how}: it is ACKed declining the offer and the dialog ended, with no CANCEL, and newuac reports the leg failed`, async function() {

      /*
      Phone                 BV                   Gateway
      |---------INVITE------>|                      |
      |                      |---------INVITE------>| (no SDP)
      |                      |<--------200 (offer)--|
      |                      |-----ACK (port 0)---->|
      |                      |---------BYE--------->|
      */

      await watched( async ( { opened, unhandled } ) => {
        await countingcancels( async ( { cancels } ) => {
          const srfscenario = new srf.srfscenario()
          const { caller, sent } = await inbound( srfscenario )
          const far = answerslate( srfscenario, offer )

          if( nochannel ) projectrtp.openchannel = async () => {
            throw new Error( "no media node" )
          }

          let confirmed = false
          let failed = false
          const leg = await caller.newuac( { "contact": "callto", "late": true }, {
            "confirm": () => confirmed = true,
            "fail": () => failed = true
          } )
          await sleep( 20 )

          expect( unhandled ).to.have.lengthOf( 0 )

          /* RFC 3261 13.2.2.4: a valid answer in the ACK, then a BYE */
          expect( far.acks ).to.have.lengthOf( 1 )
          expect( declinesall( far.acks[ 0 ] ) ).to.be.true
          expect( far.acks[ 0 ] ).to.include( "m=audio 0 " )
          expect( far.ended ).to.be.true
          expect( cancels() ).to.equal( 0 )

          expect( confirmed ).to.be.false
          expect( failed ).to.be.true
          expect( leg.established ).to.be.false
          expect( leg.hangup_cause.sip ).to.equal( cause.sip )
          expect( leg.state.cleaned ).to.be.true

          /* what happens to the caller is the application's to decide */
          expect( sent ).to.not.include( 200 )
          expect( caller.destroyed ).to.be.false
          await caller.hangup()
          await sleep( 20 )

          expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
          expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
        } )
      } )
    } )
  }

  /* the ways a late leg's 200 is declined, each with a BYE the far end never
     answers: srf resolves destroy() only once it is answered, 32 s on if
     never (Timer F) */
  const byeunanswered = [ {
    "how": "the far end's 200 offers no codec we can take",
    "offer": declined[ 0 ].offer,
    "when": "offered"
  }, {
    "how": "the caller cancels as the far end answers",
    "offer": progress().msg.body,
    "when": "opening"
  }, {
    "how": "the caller cancels before the far end answers, and its 200 comes all the same",
    "offer": progress().msg.body,
    "when": "before"
  } ]

  for( const { how, offer, when } of byeunanswered ) {
    it( `${how}, and the far end never answers our BYE: neither newuac nor the hangup waits for it`, async function() {

      await watched( async ( { opened, unhandled } ) => {
        const srfscenario = new srf.srfscenario()
        const { caller } = await inbound( srfscenario )

        const cancel = async () => {
          caller._oncanceled()
          await caller.waitforhangup()
        }
        const far = answerslate( srfscenario, offer, {
          "before": ( "before" === when )? cancel: undefined,
          "byeanswered": new Promise( () => {} )
        } )

        let held
        if( "opening" === when ) held = holdopen( projectrtp, "openchannel" )

        let failed = false
        const newuacdone = caller.newuac( { "contact": "callto", "late": true }, { "fail": () => failed = true } )

        if( held ) {
          await held.opening
          const hungup = cancel()
          const result = await Promise.race( [ hungup.then( () => "hung up" ), sleep( 500 ) ] )
          expect( result ).to.equal( "hung up" )
          held.release()
        }

        const leg = await Promise.race( [ newuacdone, sleep( 500 ) ] )
        expect( leg ).to.be.an( "object" )
        await sleep( 20 )

        expect( unhandled ).to.have.lengthOf( 0 )
        expect( far.acks ).to.have.lengthOf( 1 )
        expect( declinesall( far.acks[ 0 ] ) ).to.be.true
        expect( far.ended ).to.be.true
        expect( failed ).to.be.true
        expect( leg.state.cleaned ).to.be.true

        if( "offered" === when ) await caller.hangup()
        await sleep( 20 )
        expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
        expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
      } )
    } )
  }
} )

describe( "mix across media nodes - a call hung up while its channel moves", function() {

  afterEach( function() {
    clearcallmanager()
  } )

  beforeEach( function() {
    clearcallmanager()
  } )

  /**
   * A caller answered on "node-a", and a call dialled on its own on
   * "node-b": a queue adopts one and mixes the two. A node is modelled as a
   * remote channel has it, connection.instance (as callvideo.js does). mix()
   * moves the other call's audio to node-a, opening it from the caller's
   * channel, and that channel is held back until release().
   *
   * With remote, the other call's channel behaves as one on a remote node
   * does: close() resolves with the close object, so _onhangup leaves the
   * cleanup to the close event, and that event is held back too, until
   * the test hands it over (closes).
   * @param { boolean } [ remote ]
   */
  async function twonodes( remote = false ) {
    const srfscenario = new srf.srfscenario()
    const { caller } = await inbound( srfscenario )
    await caller.answer()

    const closes = []
    const open = projectrtp.openchannel
    if( remote ) {
      projectrtp.openchannel = function( def, cb ) {
        return open.call( this, def, ( e ) => {
          if( "close" === e.action ) closes.push( () => cb( e ) )
          else cb( e )
        } )
      }
    }
    let other
    try {
      other = await callmodule.newuac( { "contact": "callto" } )
    } finally {
      // eslint-disable-next-line require-atomic-updates
      projectrtp.openchannel = open
    }

    const oldaudio = other.channels.audio
    if( remote ) {
      const closelocal = oldaudio.close
      oldaudio.close = async ( ...a ) => {
        await closelocal( ...a )
        return { "action": "close" }
      }
    }

    const nodea = { "instance": "node-a" }
    caller.channels.audio.connection = nodea
    oldaudio.connection = { "instance": "node-b" }

    const { opening, release } = holdopen( caller.channels.audio, "openchannel" )

    const reoffers = []
    other._dialog.request = async ( opts ) => {
      reoffers.push( opts.body )
      return { "msg": { "status": 200, "body": opts.body } }
    }

    return { caller, other, oldaudio, opening, release, reoffers, closes }
  }

  it( "the other call hangs up while its channel moves: the new channel is closed, and the call is cleaned up when its old channel's close comes after", async function() {

    await watched( async ( { opened, unhandled } ) => {
      const { caller, other, opening, release, reoffers, closes } = await twonodes( true )

      const mixing = caller.mix( other )
      await opening
      await other.hangup()
      release()
      await mixing

      /* node-b's close event for the old channel arrives only now */
      await sleep( 20 )
      for( const close of closes.splice( 0 ) ) close()
      await sleep( 50 )

      expect( unhandled ).to.have.lengthOf( 0 )
      expect( reoffers ).to.have.lengthOf( 0 )
      expect( other.channels.count ).to.equal( 0 )
      expect( other.state.cleaned ).to.be.true
      expect( await callstore.stats() ).to.deep.include( { "storebycallid": 1, "storebyuuid": 1 } )

      await caller.hangup()
      await sleep( 20 )

      /* the caller's, the other call's old one and the one opened for it on node-a */
      expect( opened ).to.have.lengthOf( 3 )
      expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
      expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
    } )
  } )

  it( "the caller hangs up while the other call's channel moves: the new channel is closed, and the other call keeps its own and is not reinvited", async function() {

    await watched( async ( { opened, unhandled } ) => {
      const { caller, other, oldaudio, opening, release, reoffers } = await twonodes()

      const mixing = caller.mix( other )
      await opening
      await caller.hangup()
      release()
      await mixing
      await sleep( 50 )

      expect( unhandled ).to.have.lengthOf( 0 )
      expect( reoffers ).to.have.lengthOf( 0 )
      expect( other.destroyed ).to.be.false
      expect( other.channels.audio ).to.equal( oldaudio )
      expect( other.channels.count ).to.equal( 1 )
      expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 1 )

      await other.hangup()
      await sleep( 20 )

      expect( opened ).to.have.lengthOf( 3 )
      expect( opened.filter( ( c ) => !c.closed ) ).to.have.lengthOf( 0 )
      expect( await callstore.stats() ).to.deep.include( { "storebycallid": 0, "storebyuuid": 0 } )
    } )
  } )
} )
