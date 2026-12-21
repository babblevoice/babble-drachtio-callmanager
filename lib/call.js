
const { v4: uuidv4 } = require( "uuid" )
const events = require( "events" )
const dns = require( "node:dns" )

// @ts-ignore
const projectrtp = require( "@babblevoice/projectrtp" ).projectrtp

const sdpgen = require( "./sdp.js" )
const callstore = require( "./store.js" )

const sipauth = require( "@babblevoice/babble-drachtio-auth" )
const net = require( "net" )

const parseurire = /^(sips?):(?:([^\s>:@]+)(?::([^\s@>]+))?@)?([\w\-.]+)(?::(\d+))?((?:;[^\s=?>;]+(?:=[^\s?;]+)?)*)(?:\?(([^\s&=>]+=[^\s&=>]+)(&[^\s&=>]+=[^\s&=>]+)*))?$/
const parseuriparamsre = /([^;=]+)(=([^;=]+))?/g
const parseuriheadersre = /[^&=]+=[^&=]+/g
const sessionexpirevaluere = /^(\d+)(?:;refresher=(uac|uas))?$/

/* REFERs on a call that may fail auth before every REFER on it is refused
   unchecked (#authrefer) */
const maxreferauthfailures = 3

/**
 *
 * @param { string } s
 */
function parseuri( s ) {
  if( "object" === typeof s )
    return s

  const r = parseurire.exec( s )

  if( r ) {
    return {
      schema: r[ 1 ],
      user: r[ 2 ],
      password: r[ 3 ],
      host: r[ 4 ],
      uri: r[ 2 ] + "@" + r[ 4 ],
      port: +r[ 5 ],
      params: (r[ 6 ].match( parseuriparamsre ) || [] )
        .map( function( s ) { return s.split( "=" ) } )
        .reduce(function(params, x) { params[x[0]]=x[1] || null; return params }, {} ),
      headers: ( ( r[ 7 ] || "" ).match( parseuriheadersre ) || [])
        .map(function(s){ return s.split( "=") } )
        .reduce(function(params, x) { params[ x[ 0 ] ] = x[ 1 ]; return params }, {} )
    }
  }

  return {}
}

/**
 * The video codecs a projectrtp relay leg can carry, in our preference order.
 */
const relayvideocodecs = "h264 vp8"

/**
 * The h264 level_idc our codec registry offers (profile-level-id=42e01f,
 * level 3.1) - the ceiling for every relayed leg, see #h264levelcap.
 */
const h264registrylevel = 0x1f

/**
 * The relay-capable video codec names an SDP's video m-line carries, in its
 * order, as a space-separated string - or undefined if there are none (no
 * m=video, port 0, or only codecs/profiles the relay cannot carry, e.g. h264
 * High or packetization-mode=0; see sdpgen.relayablevideocodecs).
 * @param { object } [ remotesdp ] - an sdpgen object
 * @returns { string | undefined }
 */
function relayvideocodecsof( remotesdp ) {
  if( !remotesdp ) return
  const names = sdpgen.relayablevideocodecs( remotesdp.getrelayvideo() )
  return names.length? names.join( " " ): undefined
}

/**
 * How long to wait for a projectrtp node to say whether a channel is a relay
 * leg. A node that predates relay mode never answers livestats (it replies
 * "Unknown method"), so this bounds the delay before such a call carries on
 * audio-only.
 */
const relayprobetimeout = 1000

/**
 * Did projectrtp really open `chan` as a relay leg? A projectrtp without
 * relay mode ignores { relay: true } and opens an ordinary audio channel,
 * which would carry video through the audio mixer. Only a relay-capable
 * build has livestats() and reports relay: true.
 * @param { object } chan - a projectrtp channel
 * @returns { Promise< boolean > }
 */
async function isrelaychannel( chan ) {
  if( !chan || "function" !== typeof chan.livestats ) return false
  try {
    const stats = await chan.livestats( relayprobetimeout )
    return !!stats && true === stats.relay
  } catch( e ) {
    return false
  }
}

/**
 * No-media monitoring of the video relay leg (VIDEO-WAITING-ROOM-1). While a
 * call is established with a relay leg we poll its livestats every
 * `interval` mS; when authenticated inbound media (in.accepted + in.rtcp)
 * has not moved for `nomedia` mS we flag it (call.video.nomedia), and clear
 * it when media moves again (call.video.media). projectrtp itself closes a
 * relay leg after 20S idle, so nomedia must stay well under that. Override
 * per call or globally with options.videomonitor = { interval, nomedia }.
 */
const videomonitordefaults = {
  "interval": 2000,
  "nomedia": 8000
}

/* the longest delay a Node timer takes; anything over it is armed as 1 mS */
const maxtimerms = 2 ** 31 - 1

/**
 * The video monitor's timing from options.videomonitor, field by field over
 * videomonitordefaults. A field must be a whole number of mS of at least 1
 * (validated as videolimit validates a limit, less its "0 = unlimited": a
 * period of 0 means nothing); anything else - not a number, not finite,
 * negative, rounding down to 0 - falls back to the default. Without this a
 * non-numeric interval reached setInterval, which coerces it to about 1 mS:
 * a hot poll of the call's own relay leg.
 * @param { object } [ options ] - options.videomonitor
 * @returns { { interval: number, nomedia: number } }
 */
function videomonitoroptionsof( options ) {
  const o = { ...videomonitordefaults }
  if( !options || "object" !== typeof options ) return o
  for( const field of Object.keys( videomonitordefaults ) ) {
    const v = videolimit( options[ field ] )
    if( !v ) continue
    /* nor an interval a timer cannot hold: past 2^31-1 mS (about 24.8 days)
       Node arms the timer with 1 mS instead - the same hot poll, reached by
       writing a huge period to mean "off". nomedia is never given to a
       timer, only compared with the clock, so it has no such limit: a huge
       one does mean "never say there is no media". */
    if( "interval" === field && v > maxtimerms ) continue
    o[ field ] = v
  }
  return o
}

/**
 * What a video relay leg lets its far end send (VIDEO-WAITING-ROOM): the one
 * source of these numbers for both halves of the job. projectrtp ENFORCES
 * them on the relay leg (openchannel's relaylimits - it drops what exceeds
 * them), and our SDP ADVERTISES them on every video m-line we write
 * (sdp.setvideolimits). bitrate bits/s, burst bytes, packetrate packets/s,
 * framerate fps, maxfs 16x16 macroblocks per frame (3600 = 1280x720, either
 * orientation). 0 = unlimited, except burst: projectrtp reads burst 0 as one
 * second of bitrate, so we resolve it to exactly that (see videolimitsof).
 * Override globally and/or per call with options.videolimits, field by
 * field: defaults <- global <- per call.
 */
const videolimitdefaults = {
  "bitrate": 2000000,
  "burst": 0,
  "packetrate": 1000,
  "framerate": 30,
  "maxfs": 3600
}

/**
 * The smallest maxfs we pass on: H.264 level 1's MaxFS (99 macroblocks,
 * QCIF). No H.264 level declares less, so a smaller limit could not be
 * advertised to an H.264 sender - its SDP would promise 99 while the relay
 * dropped everything over the smaller number. A maxfs of 1-98 is raised to
 * this for every codec, so the relay and the SDP always agree. 0 stays
 * unlimited. sdp.setvideolimits applies the same floor.
 */
const videominfs = 99

/**
 * One video limit, or undefined when v does not give one. A number (or a
 * numeric string) >= 0 is rounded down; an explicit 0 is 0 (unlimited), but a
 * positive value that rounds down to 0 (0.5 fps) is not a limit of 0 - it
 * gives none, as does anything non-finite, negative or non-numeric.
 * @param { any } v
 * @returns { number | undefined }
 */
function videolimit( v ) {
  if( "number" !== typeof v && "string" !== typeof v ) return
  if( "string" === typeof v && "" === v.trim() ) return
  const n = Number( v )
  if( !Number.isFinite( n ) || 0 > n ) return
  const whole = Math.floor( n )
  if( 0 === whole && 0 !== n ) return
  return whole
}

/**
 * The layers of options.videolimits merged field by field over
 * videolimitdefaults, every field set - the relaylimits we open a relay leg
 * with and the limits our SDP advertises. Later layers win; a field a layer
 * leaves out - or gives a value videolimit rejects - falls through to the
 * layer beneath it, and in the end to the default. burst 0 (or not given by
 * any layer) resolves to one second of the final bitrate - what projectrtp
 * enforces for 0 - so lowering the bitrate alone lowers the burst with it;
 * with bitrate unlimited burst is 0 (it means nothing). maxfs is raised to
 * videominfs.
 * @param { ...object } layers - e.g. global then per-call options.videolimits
 * @returns { { bitrate: number, burst: number, packetrate: number, framerate: number, maxfs: number } }
 */
function videolimitsof( ...layers ) {
  const l = { ...videolimitdefaults }
  for( const layer of layers ) {
    if( !layer || "object" !== typeof layer ) continue
    for( const field of Object.keys( videolimitdefaults ) ) {
      const v = videolimit( layer[ field ] )
      if( undefined !== v ) l[ field ] = v
    }
  }
  if( 0 === l.bitrate ) l.burst = 0
  else if( 0 === l.burst ) l.burst = Math.floor( l.bitrate / 8 )
  if( 0 < l.maxfs && videominfs > l.maxfs ) l.maxfs = videominfs
  return l
}

/**
 * How many video monitor history entries a call keeps (oldest dropped).
 */
const videomonitorhistorymax = 50

/**
 * Authenticated inbound media on a relay leg per its livestats: accepted RTP
 * plus accepted RTCP - what projectrtp's own idle timeout watches. A relay
 * build that predates those counters reports only in.count (raw arrivals),
 * which is then the best there is.
 * @param { object } stats
 * @returns { number }
 */
function inboundcount( stats ) {
  const i = stats.in
  if( undefined === i.accepted && undefined === i.rtcp ) return Number( i.count || 0 )
  return Number( i.accepted || 0 ) + Number( i.rtcp || 0 )
}

/**
 * Are two channels on different projectrtp nodes? Only when both say.
 * @param { object } a
 * @param { object } b
 * @returns { boolean }
 */
function ondifferentnodes( a, b ) {
  const na = a.connection && a.connection.instance
  const nb = b.connection && b.connection.instance
  return !!na && !!nb && na !== nb
}

/**
 * The direction our answer gives the video m-line of a (re-)offer: the
 * mirror of the offer's (RFC 3264 6.1), or inactive for an old-style
 * c=0.0.0.0 hold.
 * @param { object } offer - an sdpgen object
 * @param { string } [ wanted ] - the pinned video codec
 * @returns { string | undefined } undefined when the offer carries no relay video
 */
function answervideodirection( offer, wanted ) {
  const ov = offer.getrelayvideo( wanted )
  if( !ov ) return
  const conn = ov.connection || offer.sdp.connection
  if( conn && "0.0.0.0" === conn.ip ) return "inactive"
  return sdpgen.mirrordirection( ov.direction || offer.sdp.direction )
}

/**
 * Close a channel we are discarding without waiting on it. A remote close()
 * is a promise that rejects if the node never answers; never let that throw.
 * @param { object } chan
 * @param { string } what - for the log
 */
function closequietly( chan, what ) {
  if( !chan ) return
  Promise.resolve().then( () => chan.close() )
    .catch( ( e ) => console.error( "closing the " + what + " failed", e ) )
}

/**
 * Does this m-line carry a DTLS fingerprint of its own?
 * @param { object } m - a parsed m-line
 * @returns { boolean }
 */
function hasfingerprint( m ) {
  return !!( m && m.fingerprint && m.fingerprint.hash )
}

/**
 * Util to convert key names to lowercase
 * @param { object } obj
 * @returns
 */
function keynameslower( obj ) {
  return Object.keys( obj ).reduce( ( accumulator, currentvalue ) => {
    accumulator[ currentvalue.toLowerCase() ] = obj[ currentvalue ]
    return accumulator
  }, {} )
}

/**
 * @summary Finds the correct key in a case-insensitive manner and retrieves the key and value.
 * @param {Object} headers - The headers object.
 * @param {string} targetKey - The key to search for.
 * @return {Object|undefined} - Returns an object with the correct key and value, or undefined if not found.
 */
function getheadervalue( headers, targetKey ) {
  const lowerCaseTargetKey = targetKey.toLowerCase()
  for(const key in headers) {
    if( key.toLowerCase() === lowerCaseTargetKey) {
      return { key, value: headers[key] }
    }
  }
}


/**
 * Used in caller id etc
 * @param { string } input
 * @returns { string }
 */
function sanitizecalleridnumber( input ) {
  if ("string" !== typeof input) return ""
  // Digits, +, #, *
  return input.replace( /[^a-zA-Z0-9+*#._-]/g, "").slice( 0, 32 )
}

/**
 * used in caller id etc
 * @param { string } input
 * @returns { string }
 */
function sanitizecalleridname( input ) {
  if ("string" !== typeof input) return ""
  // Allow letters, numbers, space, dash, underscore, dot
  return input.replace( /[^a-zA-Z0-9 \-_.',()/+*#&]/g, "" ).slice( 0, 40 )
}

/*
Enum for different reasons for hangup.
*/
const hangupcodes = {
  /* Client error responses */
  MOVED_PERMANENTLY: { "reason": "MOVED_PERMANENTLY", "sip": 301 },
  MOVED_TEMPORARILY: { "reason": "MOVED_TEMPORARILY", "sip": 302 },
  PAYMENT_REQUIRED: { "reason": "PAYMENT_REQUIRED", "sip": 402 },
  FORBIDDEN: { "reason": "FORBIDDEN", "sip": 403 },
  OUTGOING_CALL_BARRED: { "reason": "OUTGOING_CALL_BARRED", "sip": 403 },
  INCOMING_CALL_BARRED: { "reason": "INCOMING_CALL_BARRED", "sip": 403 },
  UNALLOCATED_NUMBER: { "reason": "UNALLOCATED_NUMBER", "sip": 404 },
  NOT_ALLOWED: { "reason": "NOT_ALLOWED", "sip": 405 },
  NOT_ACCEPTABLE: { "reason": "NOT_ACCEPTABLE", "sip": 406 },
  PROXY_AUTHENTICATION: { "reason": "PROXY_AUTHENTICATION", "sip": 407 },
  REQUEST_TIMEOUT: { "reason": "REQUEST_TIMEOUT", "sip": 408 },
  USER_GONE: { "reason": "USER_GONE", "sip": 410 },
  TEMPORARILY_UNAVAILABLE: { "reason": "TEMPORARILY_UNAVAILABLE", "sip": 480 },
  CALL_DOES_NOT_EXIST: { "reason": "CALL_DOES_NOT_EXIST", "sip": 481 },
  LOOP_DETECTED: { "reason": "LOOP_DETECTED", "sip": 482 },
  TOO_MANY_HOPS: { "reason": "TOO_MANY_HOPS", "sip": 483 },
  INVALID_NUMBER_FORMAT: { "reason": "INVALID_NUMBER_FORMAT", "sip": 484 },
  AMBIGUOUS: { "reason": "AMBIGUOUS", "sip": 485 },
  USER_BUSY: { "reason": "USER_BUSY", "sip": 486 },
  NORMAL_CLEARING: { "reason": "NORMAL_CLEARING", "sip": 487 },
  ORIGINATOR_CANCEL: { "reason": "ORIGINATOR_CANCEL", "sip": 487 },
  USER_NOT_REGISTERED: { "reason": "USER_NOT_REGISTERED", "sip": 487 },
  BLIND_TRANSFER: { "reason": "BLIND_TRANSFER", "sip": 487 },
  ATTENDED_TRANSFER: { "reason": "ATTENDED_TRANSFER", "sip": 487 },
  LOSE_RACE: { "reason": "LOSE_RACE", "sip": 487 },
  PICKED_OFF: { "reason": "PICKED_OFF", "sip": 487 },
  MANAGER_REQUEST: { "reason": "MANAGER_REQUEST", "sip": 487 },
  REQUEST_TERMINATED: { "reason": "REQUEST_TERMINATED", "sip": 487 },
  INCOMPATIBLE_DESTINATION: { "reason": "INCOMPATIBLE_DESTINATION", "sip": 488 },
  /* Server error responses */
  SERVER_ERROR: { "reason": "SERVER_ERROR", "sip": 500 },
  FACILITY_REJECTED: { "reason": "FACILITY_REJECTED", "sip": 501 },
  DESTINATION_OUT_OF_ORDER: { "reason": "DESTINATION_OUT_OF_ORDER", "sip": 502 },
  SERVICE_UNAVAILABLE: { "reason": "SERVICE_UNAVAILABLE", "sip": 503 },
  SERVER_TIMEOUT: { "reason": "SERVER_TIMEOUT", "sip": 504 },
  MESSAGE_TOO_LARGE: { "reason": "MESSAGE_TOO_LARGE", "sip": 513 },
  /* Global error responses */
  BUSY_EVERYWHERE: { "reason": "BUSY_EVERYWHERE", "sip": 600 },
  DECLINED: { "reason": "DECLINED", "sip": 603 },
  DOES_NOT_EXIST_ANYWHERE: { "reason": "DOES_NOT_EXIST_ANYWHERE", "sip": 604 },
  UNWANTED: { "reason": "UNWANTED", "sip": 607 },
  REJECTED: { "reason": "REJECTED", "sip": 608 }
}

/**
 * Ecapsulate a SIP exception
 * @param { object } hangupcode
 * @param { string } message
 */
class SipError extends Error {
  constructor( hangupcode, message ) {
    super( message )
    this.code = hangupcode.sip
    this.hangupcode = hangupcode
    this.name = "SipError"
  }
}

const inboundsiperros = {}
const hangupcodeskeys = Object.keys( hangupcodes )
for (let i = 0; i < hangupcodeskeys.length; i++) {
  const key = hangupcodeskeys[ i ]
  const value = hangupcodes[ key ]
  inboundsiperros[ value.sip ] = value
}


let callmanager = {
  "options": {}
}

/**
* @typedef { object } entity
* @property { string } uri full uri
* @property { string } [ username ] username part
* @property { string } [ realm ] realm (domain) part
* @property { string } [ display ] how the user should be displayed
* @property { number } [ ccc ] - Current Call Count
*/

class call {

  #noack = false
  #seexpire = callmanager.options.seexpire
  #refresher = "uac"
  #expirelasttouch = +new Date()
  #timer = true

  /**
  * Construct our call object with all defaults, including a default UUID.
  * @constructs call
  * @hideconstructor
  */
  constructor() {
    this.uuid = uuidv4()

    /**
    @enum { string } type "uas" | "uac"
    @summary The type (uac or uas) from our perspective.
    */
    this.type = "uac"

    /**
      @typedef { Object } callstate
      @property { boolean } trying
      @property { boolean } early
      @property { boolean } ringing
      @property { boolean } established
      @property { boolean } canceled
      @property { boolean } destroyed
      @property { boolean } held
      @property { boolean } authed
      @property { boolean } cleaned
      @property { boolean } refered
      @property { boolean } picked
    */

    /** @member { callstate } */
    this.state = {
      "trying": false,
      "early": false,
      "ringing": false,
      "establishing": false, /** we have received 200 but we send ack - late neg only */
      "established": false,
      "canceled": false,
      "destroyed": false,
      "held": false,
      "authed": false,
      "cleaned": false,
      "refered": false,
      "picked": false
    }

    this.counters = {
      "newuac": 0,
      "adoptions": 0,
      "adoptees": 0,
      "mixes": 0
    }

    /**
     * Protected for this module
     */
    this._state = {
      "_onhangup": false,
      "_hangup": false,
      /* playing the engaged or unobtainable tone before the hangup that
         hangup( reason, true ) scheduled (#hangupestablish) */
      "_hanguptone": false
    }

    /**
     * @private
     * @summary Headers to pass onto the b leg
     */
    this.propagate = {
      headers: {}
    }

    /**
    * @summary Channels which have been created
    */
    this.channels = {
      "audio": undefined,
      /* the video relay channel (VIDEO-WAITING-ROOM), opened alongside audio
         only when video is wanted (this.options.video, or the leg we are
         paired with negotiated it when it answered us) and the far end
         offered a video codec we accept. undefined otherwise - an audio call
         is unchanged. Once open it, not the option, is what says this call
         carries video. */
      "video": undefined,
      "closed": {
        "audio": [],
        "video": []
      },
      "secure": {
        "audio": {
          "offer": true,
          "dtlscontroller": false,
          "roleset": false
        },
        "video": {
          "offer": true,
          "dtlscontroller": false,
          "roleset": false
        }
      },
      "count": 0
    }

    /**
    * @summary Store our local and remote sdp objects
    */
    this.sdp = {
      "local": undefined,
      "remote": undefined
    }

    /**
    * @summary UACs we create
    */
    this.children = new Set()
    /**
    * @summary Who created us
    */
    this.parent = undefined

    /**
    * @summary Lifecycle callbacks supplied to newuac for this (outbound) call.
    * @type { newuaccallbacks }
    */
    this.callbacks = {}

    /** @summary Other channels which we might need - for things like opening a channel on the same node. */
    this.relatives = new Set()

    /**
     * @typedef {Object} epochs
     * @property {number} startat UNIX timestamp of when the call was started (created)
     * @property {number} answerat UNIX timestamp of when the call was answered
     * @property {number} endat UNIX timestamp of when the call ended
     */

    /** @member {epochs} */
    this.epochs = {
      "startat": Math.floor( +new Date() / 1000 ),
      "answerat": 0,
      "endat": 0,
      "mix": 0
    }

    /**
     * @typedef { object } sipdialog
     * @property { string } callid
     * @property { object } tags
     * @property { string } tags.local
     * @property { string } tags.remote
     */
    /** @member { sipdialog } */
    this.sip = {
      "callid": undefined,
      "tags": {
        "remote": "",
        "local": ""
      }
    }

    /**
    * For inbound calls - this is discovered by authentication. For outbound
    * this is requested by the caller - i.e. the destination is the registered user.
    * @type { entity }
    * Protected for this module.
    */
    this._entity

    /**
     * @summary contains network information regarding call
     */
    this.network = {
      "remote": {
        "address": "",
        "port": 0,
        "protocol": ""
      }
    }

    /**
    * @summary user definable object that allows other modules to store data in this call.
    */
    this.vars = {}

    /**
    @member {string}
    @private
    */
    this._receivedtelevents = ""

    /**
    * @private
    */
    this._promises = {
      "resolve": {
        "auth": undefined,
        "hangup": undefined,
        "events": undefined,
        "channelevent": undefined
      },
      "reject": {
        "auth": undefined,
        "channelevent": undefined
      },
      "promise": {
        "hangup": undefined,
        "events": undefined,
        "channelevent": undefined
      }
    }

    this._promises.promise.hangup = new Promise( ( resolve ) => {
      this._promises.resolve.hangup = resolve
    } )

    /**
    * @private
    */
    this._timers = {
      "auth": undefined,
      "newuac": undefined,
      "events": undefined,
      "seinterval": undefined,
      "anyevent": undefined,
      "videomonitor": undefined
    }

    /**
    * @private
    */
    this._em = new events.EventEmitter()
    this._em.setMaxListeners( 0 )

    /**
     * copy default
     * @type { calloptions }
     */
    this.options = { ...callmanager.options }
    this.options.headers = {}

    /**
    * @private
    */
    this._auth = sipauth.create( callmanager.options.proxy )

    this.referauthrequired = callmanager.options.referauthrequired

    /**
    * Enable access for other modules.
    */
    this.hangupcodes = hangupcodes

    /**
     * If the call is referred somewhere, this is the url we use
     * @type { string }
     */
    this.referingtouri

    this.errors = []

    /**
     * @summary No-media monitor of the video relay leg (VIDEO-WAITING-ROOM-1):
     * stats is the latest livestats() of channels.video, nomedia is true while
     * authenticated inbound video has not moved for options.videomonitor.nomedia
     * mS, and history records each call.video.nomedia / call.video.media.
     */
    this.videomonitor = {
      "stats": undefined,
      "at": 0,
      "nomedia": false,
      "history": []
    }
  }

  /**
   *
   * @returns { entity }
   */
  #getentityforuac() {
    if( "uac" == this.type ) {
      return this.options.entity
    }
  }

  /**
   *
   * @returns { entity }
   */
  #getentityforuas() {
    if( !this._entity ) return

    if( this._entity.uri ) {
      if( !this._entity.username ) {
        const uriparts = this._entity.uri.split( "@" )
        this._entity.username = uriparts[ 0 ]
        if( 1 < uriparts.length )
          this._entity.realm = uriparts[ 1 ]
      }
    }

    if( !this._entity.uri && this._entity.username && this._entity.realm ) {
      this._entity.uri = this._entity.username + "@" + this._entity.realm
    }

    return {
      "username": this._entity.username,
      "realm": this._entity.realm,
      "uri": this._entity.uri,
      "display": this._entity.display?this._entity.display:""
    }
  }

  /**
  * Returns the entity if known (i.e. outbound or inbound authed).
  * @returns { Promise< entity > }
  */
  get entity() {

    return ( async () => {

      let e
      if( "uac" == this.type ) {
        e = this.#getentityforuac()
      } else {
        e = this.#getentityforuas()
      }

      if( !e ) return

      const entitycalls = await callstore.getbyentity( this._entity.uri )
      let entitycallcount = 0
      if( false !== entitycalls ) entitycallcount = entitycalls.size
      e.ccc = entitycallcount

      return e

    } )()
  }

  /**
   * Set the entity information against this call. Itis either set by authentication
   * or externally (for example if we auth by network location).
   * Either ( e.uri ) or ( e.realm and e.username ) are required.
   * @param { entity } e
   */
  set entity( e ) {
    if(  !e.uri && !( e.username && e.realm )  ) return
    this._entity = e

    if( !this._entity.display ) this._entity.display = ""

    if( this._entity.uri ) {
      if( !this._entity.username ) {
        const uriparts = this._entity.uri.split( "@" )
        this._entity.username = uriparts[ 0 ]
        if( 1 < uriparts.length )
          this._entity.realm = uriparts[ 1 ]
      }
    } else if( this._entity.username && this._entity.realm ) {
      this._entity.uri = this._entity.username + "@" + this._entity.realm
    }
  }

  /**
   * @typedef remoteid
   * @property { string } [ schema ]
   * @property { string } [ password ]
   * @property { number } [ port ]
   * @property { Array } [ headers ]
   * @property { string } host
   * @property { string } user
   * @property { string } name
   * @property { string } uri
   * @property { boolean } privacy
   * @property { object } [ params ]
   * @property { string } type - "callerid" | "calledid"
   */


  /**
   *
   * @returns { object }
   */
  #getremotefromheaders() {
    let parsed = {}
    if( !this._req ) return parsed

    if( this._req.has( "p-asserted-identity" ) ) {
      parsed = this._req.getParsedHeader( "p-asserted-identity" )
    } else if( this._req.has( "remote-party-id" ) ) {
      parsed = this._req.getParsedHeader( "remote-party-id" )
    }

    /*
      bug in dratchio - this._req.has( "remote-party-id" ) returns
      name actually quoted in the string.
    */
    if( parsed.name ) parsed.name = parsed.name.replace( /^["']+|["']+$/g, "" )
    return parsed
  }

  getparsedheader( hdr ) {
    if( !this._req ) return
    if( !this._req.has( hdr ) ) return

    return this._req.getParsedHeader( hdr )
  }

  /**
   *
   * @param { object } parsed
   * @returns
   */
  #fixparseduriobj( parsed ) {

    if( !parsed ) parsed = { name: "", user: "", host: "", uri: "", privacy: false, type: "callerid" }
    const name = parsed.name

    if( !parsed.uri && parsed.user && parsed.host ) parsed.uri = parsed.user + "@" + parsed.host
    if( parsed.uri && !parsed.user && !parsed.host ) parsed = parseuri( parsed.uri )

    if( !parsed.params ) parsed.params = {}
    if( name ) parsed.name = name

    return parsed
  }

  /**
   * Remember: this is from the perspective of us - not the phone.
   * The phone perspective is the opposite
   * Inbound
   * A call is received - i.e. we receive a SIP invite
   *
   * Outbound
   * We make an outbound call. i.e. we send an INVITE
   *
   * Exceptions
   * partycalled - we send an INVITE but that is an inbound call
   * so the invite is in the opposite direction.
   * @returns { "inbound" | "outbound" }
   */
  get direction() {
    if( this.options.partycalled ) return "outbound"

    if( this.options.partycaller ) {
      console.error( "WARNING: partycaller retired - use partycalling instead" )
      return "inbound"
    }

    if( this.options.partycalling ) return "inbound"

    return "uas"===this.type?"inbound":"outbound"
  }

  /**
   *
   * @param { object } startingpoint
   */
  #overridecallerid( startingpoint ) {

    if( this.options.callerid ) {
      if( "number" in this.options.callerid ) startingpoint.user = this.options.callerid.number
      if( "name" in this.options.callerid ) startingpoint.name = this.options.callerid.name
      if( "host" in this.options.callerid ) startingpoint.host = this.options.callerid.host
    }
  }

  /**
   *
   * @param { object } startingpoint
   */
  #overridecalledid( startingpoint ) {
    startingpoint.privacy = this.options.privacy

    if( this.options.calledid ) {
      if( "number" in this.options.calledid ) {
        startingpoint.user = this.options.calledid.number
        startingpoint.uri = this.options.calledid.number + "@" + startingpoint.host
      }
      if( "name" in this.options.calledid ) startingpoint.name = this.options.calledid.name
    }
  }

  /**
   *
   * @param { object } startingpoint
   * @returns
   */
  #fromremoteheaders( startingpoint ) {
    const parsed = this.#fixparseduriobj( this.#getremotefromheaders() )
    if( parsed.uri ) startingpoint.uri = parsed.uri
    if( parsed.user ) startingpoint.user = parsed.user
    if( parsed.host ) startingpoint.host = parsed.host
    if( parsed.name ) startingpoint.name = parsed.name
  }

  /**
   *
   * @param { object } startingpoint
   * @returns { boolean }
   */
  #fromrefertouri( startingpoint ) {
    if( !this.referingtouri ) return false

    const referdest = parseuri( this.referingtouri )

    if( !referdest ) return

    if( referdest.uri ) startingpoint.uri = referdest.uri
    if( referdest.user ) startingpoint.user = referdest.user
    if( referdest.host ) startingpoint.host = referdest.host

    return true
  }

  /**
   *
   * @param { object } startingpoint
   * @returns
   */
  #fromcontact( startingpoint ) {

    const dest = parseuri( this.options.contact )
    if( !dest ) return
    if( dest.uri ) startingpoint.uri = dest.uri
    if( dest.user ) startingpoint.user = dest.user
    if( dest.host ) startingpoint.host = dest.host
  }

  /**
   *
   * @param { object } startingpoint
   * @returns
   */
  #fromdestination( startingpoint ) {
    const dest = this.destination
    startingpoint.user = dest.user
    startingpoint.host = dest.host
  }

  /**
   *
   * @param { object } startingpoint
   * @returns
   */
  #fromoutentity( startingpoint ) {

    const entity = this.options.entity
    if( !entity ) return false

    startingpoint.name = entity.display
    startingpoint.uri = entity.uri
    startingpoint.user = entity.username
    startingpoint.host = entity.realm
    return true

  }

  /**
   *
   * @param { object } startingpoint
   * @returns
   */
  #frominentity( startingpoint ) {
    const entity = this._entity
    if( !entity ) return false

    startingpoint.name = entity.display
    startingpoint.uri = entity.uri
    startingpoint.user = entity.username
    startingpoint.host = entity.realm
    return true

  }

  /**
   * We have received an INVITE
   * @param { object } startingpoint
   */
  #calledidforuas( startingpoint ) {
    this.#fromdestination( startingpoint )
  }

  /**
   * We have sent an INVITE - which could also be 3rd party
   * @param { object } startingpoint
   */
  #calledidforuac( startingpoint ) {
    if( !this.#fromoutentity( startingpoint ) ) {
      this.#fromcontact( startingpoint )
    }
  }


  /**
   * We have sent an INVITE - but it could be 3rd party
   * @param { object } startingpoint
   * @returns
   */
  #calleridforuac( startingpoint ) {
    if( !this.#fromoutentity( startingpoint ) ) {
      this.#fromcontact( startingpoint )
    }
  }

  /**
   * We have received an INVITE - so caller ID comes from headers / auth
   * @param { object } startingpoint
   */
  #calleridforuas( startingpoint ) {
    this.#frominentity( startingpoint )
    this.#fromremoteheaders( startingpoint )
  }

  /**
   * Get the caller id when we have another leg.
   * @param { object } startingpoint
   * @param { object } other
   */
  #calleridother( startingpoint, other ) {
    if( "uas" === other.type ) {
      other.#calleridforuas( startingpoint )
      other.#overridecallerid( startingpoint )
    } else {
      other.#calledidforuac( startingpoint )
      if( this.type !== other.type ) other.#fromrefertouri( startingpoint )
    }
  }

  /**
   *
   * @param { object } startingpoint
   * @param { object } other
   */
  #calledidother( startingpoint, other ) {
    if( "uas" === other.type ) {
      other.#calledidforuas( startingpoint )
      other.#overridecalledid( startingpoint )
    } else {
      other.#calleridforuac( startingpoint )
    }
  }

  /**
   *
   * @returns { object }
   */
  #callerid() {
    const startingpoint = {
      "name": "",
      "uri": "",
      "user": "0000000000",
      "host": "localhost.localdomain",
      "privacy": true === this.options.privacy,
      "type": "callerid"
    }

    if( "uas" === this.type ) {
      if( this.options.partycalled ) {
        this.#calleridforuac( startingpoint )
        const other = this.other
        if( other ) {
          this.#calleridother( startingpoint, other )
        }
      } else {
        this.#calleridforuas( startingpoint )
      }
    } else {
      if( this.options.partycalling ) {
        this.#fromoutentity( startingpoint )
        this.#overridecallerid( startingpoint )
        return startingpoint
      } else if ( this.options.partycaller ) {
        console.error( "WARNING: partycaller retired - use partycalling instead" )
        this.#fromoutentity( startingpoint )
        this.#overridecallerid( startingpoint )
        return startingpoint
      }
      const other = this.other
      if( other ) {
        this.#calleridother( startingpoint, other )
      } else {
        this.#calleridforuac( startingpoint )
      }
    }

    this.#overridecallerid( startingpoint )
    return startingpoint
  }

  /**
   * @returns { remoteid }
   */
  get callerid() {
    return this.#callerid()
  }

  /**
   *
   * @returns { object }
   */
  #calledid() {
    const startingpoint = {
      "name": "",
      "uri": "",
      "user": "0000000000",
      "host": "localhost.localdomain",
      "privacy": true === this.options.privacy,
      "type": "calledid"
    }

    if( "uas" == this.type ) {
      if( this.options.partycalled ) {
        this.#fromrefertouri( startingpoint )
      } else {
        this.#calledidforuas( startingpoint )
      }
    } else {
      if( this.options.partycalling ) {
        const other = this.other
        if( other ) {
          this.#calledidother( startingpoint, other )
        } else {
          this.#fromrefertouri( startingpoint )
        }
      } else {
        this.#calledidforuac( startingpoint )
      }
    }

    this.#overridecalledid( startingpoint )

    return startingpoint
  }

  /**
   * Returns the called object. i.e.
   * If we are inbound then this is the destination
   * If we are outbound then this is the entity we are calling
   * @returns { remoteid }
   */
  get calledid() {
    return this.#calledid()
  }

  /**
   * @param { string } c
   */
  set callerid( c ) {

    if( undefined == c ) return

    if( !this.options.callerid ) this.options.callerid = {}
    if( !this.options.callerid.number ) this.options.callerid.number = ""

    this.options.callerid.number = sanitizecalleridnumber( c )
  }

  /**
   * @param { string } c
   */
  set calleridname( c ) {

    if( undefined == c ) return

    if( !this.options.callerid ) this.options.callerid = {}
    if( !this.options.callerid.name ) this.options.callerid.name = ""

    this.options.callerid.name = sanitizecalleridname( c )
  }

  /**
   * @param { string } c
   */
  set calledid( c ) {

    if( !this.options.calledid ) this.options.calledid = {}
    if( !this.options.calledid.number ) this.options.calledid.number = ""
    if( !this.options.calledid.name ) this.options.calledid.name = ""

    this.options.calledid.number = c
  }

  /**
   * @param { string } c
   */
  set calledidname( c ) {

    if( !this.options.calledid ) this.options.calledid = {}
    if( !this.options.calledid.number ) this.options.calledid.number = ""
    if( !this.options.calledid.name ) this.options.calledid.name = ""

    this.options.calledid.name = c
  }

  /**
  @typedef destination
  @property { string } host
  @property { string } user
  */

  /**
   * Return the destination of the call.
   * If not present returns the contact.
   * @return { object }  destination - parsed uri
   */
  get destination() {
    if( undefined !== this.referingtouri ) {
      const parsed = parseuri( this.referingtouri )
      parsed.user = decodeURIComponent( parsed.user )
      return parsed
    }

    return this.contact
  }

  /**
  Return the contact of the call.
  @return { object }  destination - parsed uri
  */
  get contact() {
    if( "uac" == this.type ) {
      const parsed = parseuri( this.options.contact )
      parsed.user = decodeURIComponent( parsed.user )
      return parsed
    }

    const parsed = parseuri( this._req.msg.uri )
    parsed.user = decodeURIComponent( parsed.user )
    return parsed
  }

  /*
  State functions
  Get state as a string
  According to state machine in RFC 4235, we send early if we have received a 1xx with tag
  I am going to use 100 and 180 - which should be the same.
  */

  /**
    hasmedia
    @return { boolean } - true if the call has media (i.e. is established on not held).
  */
  get hasmedia() {
    if( this.state.held ) return false
    return true == this.state.established
  }

  /**
    trying
    @return {bool} - true if the call has been trying.
  */
  set trying( s ) {
    if( this.state.trying != s ) {
      this.state.trying = s
    }
  }

  /**
    trying
    @return { boolean } - true if the call has been trying.
  */
  get trying() {
    return this.state.trying
  }

  /**
    ringing
    @return { boolean } - true if the call has been ringing.
  */
  get ringing() {
    return this.state.ringing
  }

  /**
   * @param { boolean } r - the new state
   */
  set ringing( r ) {
    this.state.ringing = r
  }

  /**
    established - if the call isn't already established then set the answerat time.
    @param { boolean } s - true if the call has been established.
  */
  set established( s ) {
    if( this.state.established != s ) {
      this.epochs.answerat = Math.floor( +new Date() / 1000 )
      this.state.established = s
    }
    if( s ) this.#startvideomonitor()
  }

  /**
    established
    @return { boolean } - true if the call has been established.
  */
  get established() {
    return this.state.established
  }

  /**
    @summary canceled - if the call isn't already canceled then set the endat time.
    @type { boolean }
  */
  set canceled( s ) {
    if( this.state.canceled != s ) {
      this.epochs.endat = Math.floor( +new Date() / 1000 )
      this.state.canceled = s
    }
  }

  /**
    @summary is the call canceled
    @return {boolean} - true if the call has been canceled.
  */
  get canceled() {
    return true == this.state.canceled
  }

  /**
    destroyed - if the call isn't already desroyed then set the endat time.
    @param { boolean } s - true if the call has been destroyed.
  */
  set destroyed( s ) {
    if( this.state.destroyed != s ) {
      this.epochs.endat = Math.floor( +new Date() / 1000 )
      this.state.destroyed = s
    }
  }

  /**
    destroyed
    @return { boolean } - true if teh call has been destroyed.
  */
  get destroyed() {
    return true == this.state.destroyed
  }

  /**
   * Is the call ending: destroyed, cancelled, or being hung up? A hangup
   * counts from the moment it starts, from us or from the wire: one from the
   * wire (the phone's BYE) sets destroyed only once the call's other legs have
   * hung up, which can take a BYE round trip (SIP-335). A call playing the
   * engaged or unobtainable tone before its hangup counts too (SIP-336).
   * @returns { boolean }
   */
  get destroyedcancelledorhungup() {
    return this.state.destroyed || this.state.canceled || this._state._hangup ||
      this._state._onhangup || this._state._hanguptone
  }

  /**
    @summary the current state of the call as a string: trying|proceeding|early|confirmed|terminated
    @return { string }
  */
  get statestr() {
    if( this.state.established ) {
      return "confirmed"
    }

    if( this.state.ringing ) {
      return "early"
    }

    if( this.state.trying ) {
      return "proceeding"
    }

    if( this.state.destroyed ) {
      return "terminated"
    }

    return "trying"
  }

  /**
    duration
    @return { number } - the number of seconds between now (or endat if ended) and the time the call was started.
  */
  get duration() {
    if( 0 !== this.epochs.endat ) return this.epochs.endat - this.epochs.startat
    return Math.floor( +new Date() / 1000 ) - this.epochs.startat
  }

  /**
    Get the estrablished time.
    @return { number } - the number of seconds between now (or endat if ended) and the time the call was answered.
  */
  get billingduration() {
    if( 0 === this.epochs.answerat ) return 0
    if( 0 !== this.epochs.endat ) return this.epochs.endat - this.epochs.answerat
    return Math.floor( +new Date() / 1000 ) - this.epochs.answerat
  }


  /**
   * Callback for events we pass back to inerested parties.
   * Registers an event callback for this specific call. An event sink registered
   * on this member will receive events only for this call. We emit on call specific
   * emitter and a global emitter.
   * @param { string } ev - The contact string for registered or other sip contact
   * @param { (...args: any[] ) => void } cb
   */
  on( ev, cb ) {
    this._em.on( ev, cb )
  }

  /**
   * See event emitter once
   * @param { string } ev - The contact string for registered or other sip contact
   * @param { (...args: any[] ) => void } cb
   */
  once( ev, cb ) {
    this._em.once( ev, cb )
  }

  /**
   * See event emitter off
   * @param { string } ev - The contact string for registered or other sip contact
   * @param { (...args: any[] ) => void } cb
   */
  off( ev, cb ) {
    if( !cb ) {
      this._em.removeAllListeners( ev )
      return
    }

    this._em.off( ev, cb )
  }

  /**
   * See event emitter removeAllListeners
   * @param { string } [ ev ] - The contact string for registered or other sip contact
   */
  removealllisteners( ev ) {
    if( !ev ) {
      const evnames = this._em.eventNames()
      for( const evname of evnames ) {
        this._em.removeAllListeners( evname )
      }
    } else {
      this._em.removeAllListeners( ev )
    }
  }

  /**
    See event emitter setMaxListeners
    @param { number } n
  */
  setmaxlisteners( n ) {
    this._em.setMaxListeners( n )
  }

  /**
    Allows 3rd parties to emit events to listeners specific to this call.
    @param { string } ev - event name
    @param { any } argv1
  */
  emit( ev, argv1 ) {
    if( argv1 ) return this._em.emit( ev, argv1 )
    else return this._em.emit( ev, this )
  }

  /**
  Call creation event.
  @event call.new
  @type {call}
  */

  /**
  Emitted when a call is ringing
  @event call.ringing
  @type {call}
  */

  /**
  Emitted when a call is receives early
  @event call.early
  @type {call}
  */

  /**
  Emitted when a call is answered
  @event call.answered
  @type {call}
  */

  /**
  Emitted when a call is updated
  @event call.updated
  @type {call}
  */

  /**
  Emitted when a call is mixed with another call (not after unhold as this has it's own event)
  @event call.mix
  @type {call}
  */

  /**
  Emitted when a call is authed
  @event call.auth.start
  @type { object }
  */

  /**
  Emitted when a call is authed
  @event call.authed
  @type {call}
  */

  /**
  Emitted when a call auth fails
  @event call.authed.failed
  @type {call}
  */

  /**
  Emitted when a call is placed on hold
  @event call.hold
  @type {call}
  */

  /**
  Emitted when a call is taken off hold
  @event call.unhold
  @type {call}
  */

  /**
  Emitted when a call is destroyed
  @event call.destroyed
  @type {call}
  */

  /**
  Emitted immediatly called after call.destroyed
  @event call.reporting
  @type {call}
  */

  /**
  Emitted immediatly before a call is picked
  @event call.pick
  @type {call}
  */

  /**
  Emitted when the call is established with a video relay leg but no
  authenticated video (in.accepted + in.rtcp) has arrived on it for
  options.videomonitor.nomedia mS - "registered but no media flowing".
  call.videomonitor holds the latest stats and the history.
  @event call.video.nomedia
  @type {call}
  */

  /**
  Emitted when video starts to flow again after call.video.nomedia.
  @event call.video.media
  @type {call}
  */

  /**
  Emits the event call.pick to allow other parts of dial plan to give up on further processing.
  It wuld be normal to bridge this call to another after this call has been made.
  @return { call }
  */
  pick() {
    this.state.picked = true
    this._em.emit( "call.pick", this )
    return this
  }

  /**
    Delink calls logically - any calls which have parent or children they are all removed.
    when the dialog is either answered (or doesn't answer for some reason).
    The promise resolves to a new call is one is generated, or undefined if not.
    @param { boolean } [ unmix ] if true also unmix this call
    @return { call }
  */
  detach( unmix ) {
    if( this.parent ) {
      this.parent.children.delete( this )
    }

    for( const child of this.children ) {
      child.parent = false
    }

    this.parent = undefined
    this.children.clear()
    this.relatives.clear()

    if( unmix && this.channels.audio ) this.channels.audio.unmix()
    if( unmix ) this.#unmixvideo()

    return this
  }

  /**
   * Tell our video relay leg whether to send and receive (hold and unhold),
   * as the audio channel is told. Best effort; a video problem never fails
   * the call.
   * @param { { send: boolean, recv: boolean } } d
   * @param { object } [ video ] - the leg, when it is not yet channels.video
   * @private
   */
  #videodirection( d, video = this.channels.video ) {
    if( !video || "function" !== typeof video.direction ) return
    try{
      Promise.resolve( video.direction( { ...d } ) ).catch( ( e ) => console.trace( e ) )
    } catch( e ) {
      console.trace( e )
    }
  }

  /**
   * What our video relay leg was told when we were put on hold (_hold),
   * undefined while we are not held: a leg opened to replace it during the
   * hold (#rehomevideo) must be told the same.
   * @type { { send: boolean, recv: boolean } | undefined }
   * @private
   */
  #helddirection = undefined

  /**
   * Take our video relay leg out of whatever relay group it is in, wherever
   * the audio leg is unmixed to re-pair the call (detach, transfers).
   * projectrtp relay legs have audio-mix group semantics: mix( A, B ) then
   * mix( A, C ) makes a 3-party group, and mixing legs already in two
   * different groups fails - so a leg must leave its old pairing before it
   * joins a new one, exactly like audio. Best effort; a video problem never
   * fails the call.
   * @private
   */
  #unmixvideo() {
    if( !this.channels.video ) return
    try{
      Promise.resolve( this.channels.video.unmix() ).catch( ( e ) => console.trace( e ) )
    } catch( e ) {
      console.trace( e )
    }
  }

  /**
   * The video monitor's timing: videomonitordefaults, overridden by
   * options.videomonitor.
   * Each field is validated on its own (see videomonitoroptionsof).
   * @returns { { interval: number, nomedia: number } }
   * @private
   */
  #videomonitoroptions() {
    return videomonitoroptionsof( this.options.videomonitor )
  }

  /**
   * One livestats() request at a time - a slow node never stacks them up.
   * @private
   */
  #videopolling = false

  /**
   * The last time inbound video moved: { chan, count, at }.
   * @private
   */
  #videobaseline = undefined

  /**
   * Start polling our video relay leg for media flow (see
   * videomonitordefaults), once the call is established with a relay leg
   * that has livestats() - a projectrtp without it is never polled. Idempotent:
   * called wherever the call becomes established or gains a leg. The timer
   * lives in _timers, so _cleanup clears it on every teardown path; the poll
   * also stops itself once the leg or the call is gone.
   * @private
   */
  #startvideomonitor() {
    if( this._timers.videomonitor ) return
    if( !this.established || this.destroyed || this.state.cleaned ) return
    const v = this.channels.video
    if( !v || "function" !== typeof v.livestats ) return
    this._timers.videomonitor = setInterval( () => this.#videomonitortick(), this.#videomonitoroptions().interval )
  }

  /**
   * @private
   */
  #stopvideomonitor() {
    if( this._timers.videomonitor ) clearInterval( this._timers.videomonitor )
    this._timers.videomonitor = undefined
    this.#videobaseline = undefined
  }

  /**
   * One poll of the video relay leg. A livestats() that rejects or times out
   * (a remote node that does not answer) is a missed sample, never an error.
   * @private
   */
  async #videomonitortick() {
    const chan = this.channels.video
    if( this.destroyed || !chan || "function" !== typeof chan.livestats ) {
      this.#stopvideomonitor()
      return
    }

    /* on hold nobody expects media: start afresh when it comes off hold */
    if( !this.established || this.state.held ) {
      this.#videobaseline = undefined
      return
    }

    const stats = await this.#pollvideostats( chan )
    if( this.destroyed || chan !== this.channels.video ) return
    if( !stats || !stats.in ) return
    this.#videomonitorsample( chan, stats )
  }

  /**
   * Ask chan for its livestats, unless a request is already outstanding.
   * @param { object } chan
   * @returns { Promise< object | undefined > }
   * @private
   */
  async #pollvideostats( chan ) {
    if( this.#videopolling ) return
    this.#videopolling = true
    try {
      /* a local channel answers synchronously, a remote one with a promise
         that rejects after this timeout */
      return await chan.livestats( Math.min( this.#videomonitoroptions().interval, 2000 ) )
    } catch( e ) {
      return undefined
    } finally {
      this.#videopolling = false
    }
  }

  /**
   * Judge one livestats sample: authenticated inbound (in.accepted + in.rtcp)
   * standing still for options.videomonitor.nomedia mS is "no media".
   * @param { object } chan
   * @param { object } stats
   * @private
   */
  #videomonitorsample( chan, stats ) {
    const now = Date.now()
    const count = inboundcount( stats )
    this.videomonitor.stats = stats
    this.videomonitor.at = now

    const base = this.#videobaseline
    if( !base || base.chan !== chan || count !== base.count ) {
      /* a new leg (re-homed) starts a new baseline; only movement on the
         same leg counts as media resuming */
      const moved = !!base && base.chan === chan
      this.#videobaseline = { chan, count, "at": now }
      if( moved && this.videomonitor.nomedia ) this.#videomediaevent( false, stats, now - base.at )
      return
    }

    if( !this.videomonitor.nomedia && now - base.at >= this.#videomonitoroptions().nomedia )
      this.#videomediaevent( true, stats, now - base.at )
  }

  /**
   * Record and announce a change in video flow: call.video.nomedia or
   * call.video.media, on the call's emitter and the callmanager's.
   * @param { boolean } nomedia
   * @param { object } stats - the sample that decided it
   * @param { number } idlems - how long inbound video had stood still
   * @private
   */
  #videomediaevent( nomedia, stats, idlems ) {
    this.videomonitor.nomedia = nomedia
    const history = this.videomonitor.history
    history.push( {
      "at": Date.now(),
      "event": nomedia? "nomedia": "media",
      idlems,
      "in": { ...stats.in },
      "out": { ...( stats.out || {} ) }
    } )
    if( history.length > videomonitorhistorymax ) history.shift()

    const ev = nomedia? "call.video.nomedia": "call.video.media"
    try {
      this._em.emit( ev, this )
      callmanager.options.em.emit( ev, this )
    } catch( e ) {
      console.trace( e )
    }
  }

  /**
   * Have we and othercall fixed the same video codec (see #pincommonvideocodec)?
   * @param { call } othercall
   * @returns { boolean }
   * @private
   */
  #samevideocodec( othercall ) {
    return !!this.#commonvideocodec && this.#commonvideocodec === othercall.#commonvideocodec
  }

  /**
   * Bridge our video relay leg with othercall's, when both have one. The
   * relay cannot transcode, so only when both legs fixed the SAME codec, and
   * it cannot relay between nodes, so only when both legs sit on one node
   * (#mixdifferentnode re-homes them first), and never a DTLS-SRTP leg with a
   * plain RTP one unless the application allowed it (options.videoplain). A
   * refused mix (projectrtp
   * returns false, e.g. legs already in different relay groups) or one that
   * throws is logged - video never fails a call, it stays audio-only.
   * @param { call } othercall
   * @param { boolean } [ requirecodec ] - check the pinned codecs match
   * @returns { Promise< boolean > } true when the mix was issued and accepted
   * @private
   */
  async #mixvideo( othercall, requirecodec = true ) {
    const ours = this.channels.video
    const theirs = othercall && othercall.channels.video
    if( !ours || !theirs ) return false

    if( requirecodec && !this.#samevideocodec( othercall ) ) return false

    /* never a DTLS-SRTP leg with a plain RTP one: anybody who sent a datagram
       to the plain leg's port would be sent the secure party's video
       (#pairedvideotransportdiffers). Negotiation already keeps a call's own
       relatives apart; this is the same rule for every other pairing mix()
       can make - a queue's adoption, a transfer - where the two legs were
       negotiated without sight of each other. */
    if( this.#videotransportdiffers( othercall ) ) {
      console.error( "not mixing a DTLS-SRTP video relay leg with a plain RTP one - carrying audio only (options.videoplain allows it)" )
      return false
    }

    if( ondifferentnodes( ours, theirs ) ) {
      console.error( "not mixing video relay legs on different projectrtp nodes" )
      return false
    }

    try {
      const mixed = await ours.mix( theirs )
      if( false === mixed ) {
        console.error( "projectrtp refused to mix the video relay legs - carrying audio only" )
        return false
      }
      return true
    } catch( e ) {
      console.error( "mixing the video relay legs failed - carrying audio only", e )
      return false
    }
  }

  /**
  * Logically adopt a child call
  * @param { object } other
  * @param { boolean } [ mix ]
  * @return { call }
  */
  adopt( other, mix ) {
    other.parent = this
    this.children.add( other )
    other.moh = this.moh

    this.counters.adoptions += 1
    other.counters.adoptees += 1

    /* maintain privacy */
    if ( this.options.privacy )
      other.options.privacy = this.options.privacy

    /* When we adopt-and-mix (enterprise queues and ring groups connect this
       way rather than via #answerparent) we are the parent leg. preconnect
       runs before the mix (projectrtp cannot play into a mixing channel),
       then we mix, then postconnect. Only take the deferred (hook) path when a
       hook is actually registered - otherwise mix synchronously in this tick,
       exactly as before, so callers that assume the mix has been issued on
       return (recording, queue setup) don't race a microtask. */
    if( mix ) {
      if( this.callbacks && ( this.callbacks.preconnect || this.callbacks.postconnect ) ) {
        this.#notifyconnecthook( this, other, "preconnect" )
          .then( () => this.mix( other ) )
          .then( () => this.#notifyconnecthook( this, other, "postconnect" ) )
          .catch( ( e ) => console.trace( e ) )
      } else {
        this.mix( other )
      }
    }
    return this
  }

  /**
   * Create a bond between us and another call. This is currently only used
   * to provide other channels we know we might need to open a channel on
   * the same node as. (replaces preferredcall)
   * @param { object } relative
   * @return { call }
   */
  bond( relative ) {
    if( !relative ) return this
    this.relatives.add( relative )
    return this
  }

  /**
   * Register a handler to run once, on this (caller) leg, immediately BEFORE we
   * are mixed with a party connecting to us - whether via a direct bridge
   * (#answerparent) or an adopt-and-mix (enterprise queues, ring groups). Use
   * this to play a prompt to each leg on connect: projectrtp cannot play into a
   * channel that is being mixed, so it must happen before the mix. The handler
   * is passed the connecting (callee/agent) leg and fires at most once.
   * @param { connecthookcallback } handler
   * @return { call }
   */
  preconnect( handler ) {
    this.callbacks.preconnect = handler
    return this
  }

  /**
   * Register a handler to run once, on this (caller) leg, immediately AFTER we
   * are mixed with a party connecting to us. Counterpart to preconnect() for
   * work that should happen once the two legs are bridged. The handler is passed
   * the connecting (callee/agent) leg and fires at most once.
   * @param { connecthookcallback } handler
   * @return { call }
   */
  postconnect( handler ) {
    this.callbacks.postconnect = handler
    return this
  }

  /**
   * Disown distant relatives.
   * @return { call }
   */
  disown() {
    this.relatives.clear()
    return this
  }

  /**
    Called from newuac when we receive a 180
    @private
  */
  _onring() {
    if( this.state.ringing ) return
    this.state.ringing = true
    if( undefined !== this.parent ) {
      this.parent.ring()
    }

    this._em.emit( "call.ringing", this )
    callmanager.options.em.emit( "call.ringing", this )
  }

  /**
    Called from newuac when we receive a 183
    @private
    @returns { Promise }
  */
  async _onearly() {

    try {
      if( this.state.established ) return
      if( !this._res || !this._res.msg || !this._res.msg.body ) return

      /* we have this._res */
      this.sdp.remote = sdpgen.create( this._res.msg.body )
      this.#parsesrtpsetup()
      await this.answer( { "early": true } )

      if( !this.parent || this.parent.state.established ) return

      await this.parent.answer( { "early": true } )
      await this.channels.audio.mix( this.parent.channels.audio )

      this.parent._res.send( 183, {
        headers: {
          "User-Agent": "project",
          "Supported": "replaces"
        },
        "body": this.parent.sdp.local.toString()
      } )
    } catch( e ) {
      throw new Error( e )
    }
  }

  /**
   *
   * @returns { boolean } - true if an error has occured
   */
  #answerparenterrors() {
    if( !this.parent.established ) {
      this.hangup( hangupcodes.USER_GONE )
      return true
    }

    /* are we still established? */
    if( !this.established || this.state.destroyed || this.parent.destroyed ) return true
    if( !this.channels.audio ) {
      /* something bad has happened */
      this.hangup( hangupcodes.NOT_ACCEPTABLE )
      return true
    }

    if( !this.parent.channels.audio ) {
      this.hangup( hangupcodes.USER_GONE )
      return true
    }

    return false
  }

  /**
   * Fire a parent leg's connect hook (preconnect/postconnect) exactly once, as
   * a child leg connects to it. Handlers are registered on the caller leg via
   * call.preconnect()/call.postconnect() (stored on callbacks - vars is reserved
   * for client apps) and cleared here so each runs once per registration (i.e.
   * once per call) even if the caller subsequently connects to further legs
   * (re-queue, transfer, ...).
   * @param { call } parentleg - the leg the handler was registered on (the caller)
   * @param { call } childleg - the leg that is connecting (callee/agent)
   * @param { string } hook - "preconnect" (before the mix) or "postconnect" (after)
   * @returns { Promise< void > }
   * @private
   */
  async #notifyconnecthook( parentleg, childleg, hook ) {
    if( !parentleg || !parentleg.callbacks || !parentleg.callbacks[ hook ] ) return

    const handler = parentleg.callbacks[ hook ]
    parentleg.callbacks[ hook ] = undefined /* fire once */

    try {
      await handler( childleg )
    } catch( e ) {
      console.trace( e )
    }
  }

  /* our parent's answer was ours (#answerparent): the caller has had our 200,
     so this leg was answered whatever happens to it afterwards */
  #answeredparent = false

  /**
   *
   * @returns { Promise< object > } - return ourself
   */
  // eslint-disable-next-line complexity
  async #answerparent() {
    if( !this.parent ) return

    if( !this.parent.established ) {
      /* our leg negotiated video (VIDEO-WAITING-ROOM), so let the parent's
         answer accept the caller's video offer too - without this the
         caller's video m-line is rejected with port 0 and the call is
         audio-only in one direction. Only when the caller's own offer
         carries video we can relay - an audio-only caller must stay
         audio-only, or its answer opens a relay leg that has nothing to
         carry.

         It is asked for this one answer and written nowhere: the parent's
         own options are left as the application set them. What the answer
         leaves behind is the parent's video relay leg, and everything later
         is decided from that leg - a re-offer of the parent's video m-line
         (a session refresh, a hold) is answered on it for as long as it is
         open, and what it is bridged to is decided per pairing (mix()
         bridges video only when both legs have a relay leg on the same
         codec). A parent re-paired with an audio-only leg carries no wish
         for video over from the leg that answered it. */
      const video = !!this.channels.video && !!relayvideocodecsof( this.parent.sdp.remote )
      const parent = this.parent
      try {
        await parent.answer( { video } )
      } catch( e ) {
        console.trace( e )
      }
      if( parent.established ) this.#answeredparent = true
    }

    if( this.#answerparenterrors() ) return this

    /* preconnect: our parent leg's handler runs BEFORE the mix. projectrtp
       cannot play audio into a channel that is being mixed, so a prompt that
       must be heard on connect is played to each leg separately here (both
       channels are open by this point), then we mix. Only yield when a hook is
       actually registered - a normal bridge must mix synchronously in this tick
       exactly as before, or recording/queue setup that assumes the mix has been
       issued can race. */
    if( this.parent.callbacks.preconnect ) {
      await this.#notifyconnecthook( this.parent, this, "preconnect" )
    }

    this.channels.audio.mix( this.parent.channels.audio )

    /* bridge the video relay legs when both ends negotiated one - video is
       relayed leg to leg exactly like audio (VIDEO-WAITING-ROOM). Awaited,
       unlike the audio mix above, so call.mix (and connect hooks) fire once
       video is bridged too - at the cost of one relay round-trip. */
    await this.#mixvideo( this.parent, false )

    this._em.emit( "call.mix", this )
    callmanager.options.em.emit( "call.mix", this )
    this.parent._em.emit( "call.mix", this.parent )
    callmanager.options.em.emit( "call.mix", this.parent )

    this.epochs.mix = Math.floor( +new Date() / 1000 )
    if( this.parent ) this.parent.epochs.mix = Math.floor( +new Date() / 1000 )

    /* Now we are bridged/mixed with our parent, notify any post-connect handlers.
       The child-level handler is the one supplied to this leg's own newuac; the
       parent-leg postconnect is registered on the caller via call.postconnect(). */
    if( this.callbacks.onconnect ) {
      try {
        await this.callbacks.onconnect( this )
      } catch( e ) {
        console.trace( e )
      }
    }

    if( this.parent.callbacks.postconnect ) {
      await this.#notifyconnecthook( this.parent, this, "postconnect" )
    }

    return this
  }

  /**
    On an early negotiation we have already sent our sdp without
    knowing what the otherside is going to offer. We now have the
    other sides SDP so we can work out the first common CODEC.
    this = child call (the new call - the bleg)
    @private
  */
  async _onearlybridge() {
    if( this.destroyed ) return

    this.#addevents( this._dialog )
    /* answered then gone before we could listen - nothing to bridge */
    if( this.#hungupbeforelistening( this._dialog ) ) return

    this.sdp.remote = sdpgen.create( this._dialog.remote.sdp )

    const selectedcodec = this.sdp.remote.intersection( this.options.preferedcodecs, true )
    if( !selectedcodec ) {
      return this.hangup( hangupcodes.INCOMPATIBLE_DESTINATION )
    }

    this.sdp.local.select( selectedcodec )
    if( true === this.options.rfc2833 && this.sdp.remote.has( "2833" ) ) {
      this.sdp.local.addcodecs( "2833" )
    }

    this.#parsesrtpsetup()

    this.sdp.remote.setdynamepayloadtypes( this.sdp.local )

    const channeldef = await this.#createchannelremotedef()
    if( !channeldef )
      return this.hangup( hangupcodes.INCOMPATIBLE_DESTINATION )

    this.channels.audio.remote( channeldef.remote )
    await this.#adoptanswervideo()
    await this.#answerparent()
    return this
  }

  /**
   * We offered video (VIDEO-WAITING-ROOM) and the answer has arrived. Point
   * our video relay leg at the answerer's video address, or - if they
   * declined video (no video m-line / port 0) - tear the leg down. Best-
   * effort; a problem here never fails the (established) call.
   * @private
   */
  async #adoptanswervideo() {
    if( !this.channels.video ) return
    /* where the leg points now - #createvideochandef records the new def */
    const previous = this.#videoremote
    let videodef
    try{
      videodef = await this.#createvideochandef( true )
    } catch( e ) {
      videodef = undefined
    }

    /* #createvideochandef waits (it resolves the far end's address), and the
       call may have hung up or the leg closed while it did: the leg we
       started with is then gone, and there is nothing left to point */
    const video = this.channels.video
    if( !video || this.destroyed ) return

    if( videodef && videodef.remote ) {
      /* only when it changed: remote() with a dtls block restarts the leg's
         DTLS handshake, so re-applying an unchanged (re-)answer would drop
         live video on every re-INVITE */
      if( JSON.stringify( previous ) !== JSON.stringify( videodef.remote ) )
        video.remote( videodef.remote )
      this.#startvideomonitor()
      return
    }

    /* declined - drop the unused relay leg */
    const declined = this.channels.video
    this.channels.video = undefined
    this.#videoremote = undefined
    /* not waited for: this runs before the parent is answered, and inside a
       re-INVITE, and a media node slow to confirm the close of a leg nobody
       uses must not hold either up (as hangup does not wait, see _onhangup) */
    closequietly( declined, "declined video leg" )
  }

  /**
    Accept and bridge to calls with late negotiation.
    this = child call (the new call - the bleg)
    OR
    this = standalone call - no other legs
    @private
  */
  async _onlatebridge() {

    if ( this._dialog.res )
      this.sdp.remote = sdpgen.create( this._dialog.res.msg.body )
    else
      this.sdp.remote = sdpgen.create( this._req.msg.body )

    this.#parsesrtpsetup()

    const selectedcodec = this.sdp.remote.intersection( this.options.preferedcodecs, true )
    if( !selectedcodec ) {
      return this.hangup( hangupcodes.INCOMPATIBLE_DESTINATION )
    }

    const channeldef = await this.#createchannelremotedef()
    if( !channeldef ) {
      this.hangup( hangupcodes.INCOMPATIBLE_DESTINATION )
      return
    }

    if ( this.channels.audio ) {
      this.channels.audio.close()
      delete this.channels.audio
    }

    await this.#openrelatedchannel( channeldef )

    if ( !this.channels.audio ) {
      this.#servererror( "Failed to open channel" )
      return
    }

    this.sdp.local = sdpgen.create()
      .addcodecs( selectedcodec )
      .setconnectionaddress( this.channels.audio.local.address )
      .setaudioport( this.channels.audio.local.port )
      .setdynamepayloadtypes( this.sdp.remote )

    if( true === this.options.rfc2833 ) {
      this.sdp.local.addcodecs( "2833" )
    }

    /* Late negotiation is intentionally audio-only: no video relay leg is
       opened here, so #mirroranswermedia rejects any offered video (port 0). */
    this.#mirroranswermedia()

    if( this._iswebrtc ) {
      const ch = this.channels.audio
      this.sdp.local.addssrc( ch.local.ssrc )
        .secure( ch.local.dtls.fingerprint, this.#getsrtpsetup( this.channels.secure.audio ) )
        .addicecandidates( ch.local.address, ch.local.port, ch.local.icepwd )
        .rtcpmux()
        .icelite()
    }

    try {
      this._dialog = await this._dialog.ack( this.sdp.local.toString() )
    } catch( e ) {
      if( this.destroyed ) return
      this.hangup( hangupcodes.USER_GONE )
      return
    }

    this.established = true
    await this.#listenthenanswerparent()

    return this
  }

  /**
   * Start listening to our (now confirmed) dialog, then bridge with and
   * answer our parent - unless the far end has already hung up.
   * @returns { Promise< void > }
   */
  async #listenthenanswerparent() {
    this.#addevents( this._dialog )
    /* answered then gone before we could listen - nothing to bridge */
    if( this.#hungupbeforelistening( this._dialog ) ) return

    await this.#answerparent()
  }

  /**
    Sometimes we don't care who if we are the parent or child - we just want the other party
    @return { object | boolean } returns call object or if none false
  */
  get other() {
    if( this.parent ) return this.parent
    return this.child
  }

  /**
   * Return specifically first child - prefer established otherwise first
   */
  get child() {
    /* first established */
    for( const child of this.children ) {
      if( child.established ) {
        return child
      }
    }

    /* or the first */
    if( 0 < this.children.size ) return this.children.values().next().value

    return false
  }

  /**
    auth - returns promise. This will force a call to be authed by a client. If the call
    has been refered by another client that has been authed this call will assume that auth.
    @todo check refering call has been authed
    @return { Promise } Returns promise which resolves on success or rejects on failed auth. If not caught this framework will catch and cleanup.
  */
  async auth() {

    if( undefined === callmanager.options.userlookup ) {
      console.trace( "no userlookup function provided" )
      return
    }

    /* we have been requested to auth - so set our state to unauthed */
    this.state.authed = false

    /* if we are supplied with an auth header that means it is getting the auth nonce elsewhere - our registrar. */
    if( this._auth.has( this._req ) ) {
      /* if the client has supplied the header */
      if( callmanager.options.registrar && !this._auth.equal( sipauth.parseauthheaders( this._req ) ) ) {
        const auth = callmanager.options.registrar.getauth( this._req )
        if( auth ) {
          this._auth = auth
        }
      }

      /* whatever the outcome above, we must immediatly check */
      await this._onauth( this._req, this._res )
      return
    }

    const authtimeoutms = 5000
    this._timers.auth = setTimeout( () => {
      /* something has overtaken events and cleaned us up already */
      if( !this._promises.reject ) return
      if( !this._promises.reject.auth ) return

      const rej = this._promises.reject.auth
      this._promises.resolve.auth = undefined
      this._promises.reject.auth = undefined
      this._timers.auth = undefined

      rej( new SipError( hangupcodes.REQUEST_TIMEOUT, "Auth timed out" ) )
      this.hangup( hangupcodes.REQUEST_TIMEOUT )

    }, authtimeoutms )

    const authpromise = new Promise( ( resolve, reject ) => {
      this._promises.resolve.auth = resolve
      this._promises.reject.auth = reject
    } )

    const e = await this.entity
    let authrealm
    if( e ) authrealm = e.realm
    /* Fresh auth */
    this._auth = sipauth.create( callmanager.options.proxy )
    this._auth.requestauth( this._req, this._res, authrealm )

    await authpromise

  }

  /**
    Called by us we handle the auth challenge in this function
    @private
  */
  async _onauth( req, res ) {

    this._req = req
    this._res = res

    req.on( "cancel", ( /*req*/ ) => this._oncanceled( /*req*/ ) )

    if( !this._auth.has( this._req ) ) return false

    const authorization = this._auth.parseauthheaders( this._req )
    const user = await callmanager.options.userlookup( authorization.username, authorization.realm )
    this._em.emit( "call.auth.start", { call: this, user } )
    callmanager.options.em.emit( "call.auth.start", { call: this, user } )

    if( !user || !this._auth.verifyauth( this._req, authorization, user.secret ) ) {

      if( this._auth.stale ) {
        const e = await this.entity
        let authrealm
        if( e ) authrealm = e.realm
        this._auth.requestauth( this._req, this._res, authrealm )
        return false
      }

      this._em.emit( "call.authed.failed", this )
      callmanager.options.em.emit( "call.authed.failed", this )

      await this.hangup( hangupcodes.FORBIDDEN )

      const reject = this._promises.reject.auth
      this._promises.resolve.auth = undefined
      this._promises.reject.auth = undefined

      clearTimeout( this._timers.auth )
      this._timers.auth = undefined

      if( reject ) reject( new SipError( hangupcodes.FORBIDDEN, "Bad Auth" ))

      return false
    }

    clearTimeout( this._timers.auth )
    this._timers.auth = false

    await this.#authpassed( authorization, user )

    const resolve = this._promises.resolve.auth
    this._promises.resolve.auth = undefined
    this._promises.reject.auth = undefined
    this._timers.auth = undefined
    if( resolve ) resolve()

    this._em.emit( "call.authed", this )
    callmanager.options.em.emit( "call.authed", this )

    return this.state.authed
  }

  /**
   * Credentials have passed: the call now belongs to the user they name.
   * @param { object } authorization - the parsed credentials
   * @param { object } user - what userlookup returned for them
   */
  async #authpassed( authorization, user ) {
    this._entity = {
      "username": authorization.username,
      "realm": authorization.realm,
      "uri": authorization.username + "@" + authorization.realm,
      "display": !user.display?"":user.display
    }

    this.state.authed = true
    await callstore.set( this )
  }

  /**
   * Whether the request's credentials answer a challenge: ours, or the
   * registrar's, which then checks them from now on. No credentials, or ones
   * for a nonce nobody here gave, answer nothing: they are to be challenged,
   * not refused.
   * @returns { boolean }
   */
  #answerschallenge() {
    if( !this._auth.has( this._req ) ) return false
    if( this._auth.equal( this._auth.parseauthheaders( this._req ) ) ) return true
    if( !callmanager.options.registrar ) return false

    const regauth = callmanager.options.registrar.getauth( this._req )
    if( !regauth ) return false

    this._auth = regauth
    return true
  }

  /* REFERs on this call whose credentials have failed (#authrefer) */
  #referauthfailures = 0

  /**
   * Auth a REFER sent on this call. Unlike auth() and _onauth(), which auth
   * the INVITE, this never ends the call: a REFER that fails is refused on its
   * own transaction, and the dialog stays up (RFC 3261 12.2.1.2: of the
   * responses to a request in a dialog, only a 481 or a 408 ends it).
   *
   * - No credentials: challenge the REFER, and stop there. The phone answers
   *   with a new REFER carrying credentials, on a new transaction, which comes
   *   back through here and runs the transfer. No timer waits for it: a phone
   *   that does not answer has given up on the transfer, not on the call.
   * - Credentials for the registrar's nonce (the phone took it from its
   *   registration): checked with the registrar's auth, which the call then
   *   keeps, as for an INVITE.
   * - Credentials for a nonce nobody here gave: a new challenge, as if there
   *   were none.
   * - Credentials that fail: 403, or a new challenge if our nonce has gone
   *   stale.
   * - Credentials for a user other than the one the call belongs to, if it
   *   belongs to one: 403, with no lookup. A REFER moves the call it is sent
   *   on, so it is that call's user's to send: the credentials of anybody
   *   else, in any realm, took the call over - its entity, and the auth
   *   events for their user. A call that belongs to nobody takes on the
   *   REFER's user, and the call it transfers picks it up (see the handler).
   * - Once REFERs on the call have failed auth maxreferauthfailures times
   *   since the last that passed: 403 for every REFER, whatever it carries,
   *   and no lookup. The call stays
   *   up whatever its REFERs do, so this is all that ends a phone guessing
   *   passwords on it: a stale nonce's challenge hands out a new one.
   * - The call ends, or begins to, while the credentials' user is looked up:
   *   487, whatever the credentials, and no auth events.
   * this._req must be the REFER: the handler sets it before calling this.
   * @param { object } req - the REFER
   * @param { object } res - its response
   * @returns { Promise< { signer?: object } | false > } - if the REFER passed
   * and may run, the user who signed it ({ username, realm }), when there was
   * a check to sign; false if it has had its final response
   */
  async #authrefer( req, res ) {

    if( undefined === callmanager.options.userlookup ) {
      console.trace( "no userlookup function provided" )
      return {}
    }

    if( maxreferauthfailures <= this.#referauthfailures ) {
      res.send( 403 )
      return false
    }

    /* No credentials, or credentials for a nonce nobody here gave (a
      challenge of ours since replaced, or one from an old call): challenge
      with a new nonce. The challenge says stale=false: the old answer is not
      checked, and stale=true would need a digest check against the phone's
      nonce, which auth doesn't offer. */
    if( !this.#answerschallenge() ) {
      this._auth = sipauth.create( callmanager.options.proxy )
      await this.#challengerefer( req, res )
      return false
    }

    const authorization = this._auth.parseauthheaders( req )
    if( this._entity && !this.#belongsto( authorization ) ) return this.#refuserefer( res )

    const user = await callmanager.options.userlookup( authorization.username, authorization.realm )

    /* The call may have ended, or begun to, while the lookup was pending:
      whatever the credentials, it takes on no user and fires no auth events. */
    if( this.#refuseifending( res ) ) return false

    if( user && this._auth.verifyauth( req, authorization, user.secret ) ) return this.#acceptrefer( authorization, user )

    if( this._auth.stale ) {
      this.#referauthfailures++
      await this.#challengerefer( req, res )
      return false
    }

    return this.#refuserefer( res )
  }

  /**
   * Take a REFER whose credentials have passed: the call's auth events, and
   * the call takes on the user if it belongs to nobody.
   * @param { { username: string, realm: string } } authorization - the
   * REFER's credentials
   * @param { object } user - their user, from userlookup
   * @returns { Promise< { signer: object } > } - the user who signed it
   */
  async #acceptrefer( authorization, user ) {
    /* Only once the credentials pass. _onauth emits call.auth.start before
      it checks them, which is safe for an INVITE: a call whose INVITE fails
      auth ends. This call stays up whatever happens to the REFER, and
      listeners take call.auth.start's user as the call's own (babble-sip
      sets call.vars.user from it). */
    /* credentials that pass show the phone knows its password: its
      earlier failures were not guesses, so they count no more */
    this.#referauthfailures = 0

    this._em.emit( "call.auth.start", { call: this, user } )
    callmanager.options.em.emit( "call.auth.start", { call: this, user } )

    /* a REFER never changes whose the call is: one that has a user keeps
      it, and its REFER was signed by that user (#authrefer) */
    if( !this._entity ) await this.#authpassed( authorization, user )

    this._em.emit( "call.authed", this )
    callmanager.options.em.emit( "call.authed", this )
    return { "signer": { "username": authorization.username, "realm": authorization.realm } }
  }

  /**
   * Refuse a REFER whose credentials have failed, with a 403, and count it
   * against the call (maxreferauthfailures).
   * @param { object } res - the REFER's response
   * @returns { false } - the REFER has had its final response
   */
  #refuserefer( res ) {
    this.#referauthfailures++

    this._em.emit( "call.authed.failed", this )
    callmanager.options.em.emit( "call.authed.failed", this )

    res.send( 403 )
    return false
  }

  /**
   * Does this call belong to user, as credentials name one?
   * @param { { username: string, realm: string } } user
   * @returns { boolean } - false for a call that belongs to nobody
   */
  #belongsto( user ) {
    const e = this._entity
    if( !e || !user ) return false
    return e.username === user.username && e.realm === user.realm
  }

  /**
   * Challenge a REFER with this._auth, in the realm of the call's entity if it
   * has one. If no challenge can be made (no domain in the From header), refuse
   * the REFER instead.
   * @param { object } req - the REFER
   * @param { object } res - its response
   */
  async #challengerefer( req, res ) {
    const e = await this.entity
    let authrealm
    if( e ) authrealm = e.realm

    if( this._auth.requestauth( req, res, authrealm ) ) return
    /* auth may have answered already: 400 for no From header, and since
       SIP-305 403 for a From with no domain */
    if( !res.finalResponseSent ) res.send( 403 )
  }

  /**
   * Answer a REFER 487 (Request Terminated) if this call has ended or is
   * hanging up, so that it neither auths nor transfers a call that is going.
   * RFC 3261 15.1.2 recommends 487 for requests still pending when a BYE
   * ends their dialog.
   *
   * Once drachtio-server has torn the dialog down, it has already answered
   * the REFER 500 itself, and drops this 487: srf sends it without a
   * callback, so nothing is raised here.
   * @param { object } res - the REFER's response
   * @returns { boolean } true if the REFER has been answered and must go no
   * further
   */
  #refuseifending( res ) {
    if( !this.destroyedcancelledorhungup ) return false
    res.send( 487 )
    return true
  }

  /**
    Called by us to handle call cancelled
    @private
  */
  _oncanceled( /*req, res*/ ) {
    this.canceled = true

    for( const child of this.children ) {
      child.hangup( hangupcodes.ORIGINATOR_CANCEL )
    }

    this._onhangup( "wire", hangupcodes.ORIGINATOR_CANCEL )
  }

  /**
    Called by us to handle DTMF events. If it finds a match it resolves the Promise created by waitfortelevents.
    @private
  */
  _tevent( e ) {
    this._receivedtelevents += e

    if( undefined !== this.eventmatch ) {
      const ourmatch = this._receivedtelevents.match( this.eventmatch )
      if( null !== ourmatch ) {

        delete this.eventmatch
        this._receivedtelevents = this._receivedtelevents.slice( ourmatch[ 0 ].length + ourmatch.index )

        if( this._promises.resolve.events ) {
          const r = this._promises.resolve.events

          this._promises.resolve.events = undefined
          this._promises.promise.events = undefined
          r( ourmatch[ 0 ] )
        }

        if( this._timers.events ) {
          clearTimeout( this._timers.events )
          this._timers.events = undefined
        }
      }
    }
  }

  /**
    Called by our call plan to wait for events for auto attendant/IVR.
    @param { string | RegExp } [match] - reg exp matching what is required from the user.
    @param { number } [timeout] - time to wait before giving up.
    @return { Promise } - the promise either resolves to a string if it matches or undefined if it times out..
  */
  waitfortelevents( match = /[0-9A-D*#]/, timeout = 30000 ) {

    if( this.destroyed ) throw Error( "Call already destroyed" )
    if( this._promises.promise.events ) return this._promises.promise.events

    this._promises.promise.events = new Promise( ( resolve ) => {

      this._timers.events = setTimeout( () => {

        if( this._promises.resolve.events ) {
          this._promises.resolve.events()
        }

        this._promises.resolve.events = undefined
        this._promises.promise.events = undefined
        this._timers.events = undefined
        delete this.eventmatch

      }, timeout )

      if( "string" === typeof match ){
        this.eventmatch = new RegExp( match )
      } else {
        this.eventmatch = match
      }

      this._promises.resolve.events = resolve

      /* if we have something already in our buffer */
      this._tevent( "" )
    } )

    return this._promises.promise.events
  }

  /**
    Clear our current buffer to ensure new input
  */
  clearevents() {
    this._receivedtelevents = ""
  }

  /**
    If we are not ringing - send ringing to the other end.
  */
  ring() {

    if( "uac" === this.type ) return

    if ( this.established ) {
      this.play( this.ringsoup )
    } else if( !this.ringing ) {
      this.state.ringing = true
      this._res.send( 180, {
        headers: {
          "User-Agent": "project",
          "Supported": "replaces"
        }
      } )

      this._em.emit( "call.ringing", this )
      callmanager.options.em.emit( "call.ringing", this )
    }
  }

  /**
   * Play a sound soup
   * @param { object } soup
   * @returns { Boolean }
  */
  play( soup ) {
    if( !this.channels.audio ) return false
    if( !this.established && !this.state.early ) return false
    if( !soup ) return false

    this.channels.audio.play( soup )
    return true
  }

  /**true
    Shortcut to hangup with the reason busy.
  */
  busy() {
    this.hangup( hangupcodes.USER_BUSY )
  }

  /**
   * @private
   */
  get _iswebrtc() {

    /* Have we received remote SDP? Find the audio m-line by type - indexing
       media[ 0 ] misreads any offer whose first m-line is not audio. */
    if( this.sdp.remote ) {
      const audio = this.sdp.remote.liveaudio()
      return !!audio &&
            -1 !== audio.protocol.toLowerCase().indexOf( "savpf" ) /* 'UDP/TLS/RTP/SAVPF' */
    }

    if( !this.options || !this.options.contact ) return false
    return -1 !== this.options.contact.indexOf( ";transport=ws" )

  }

  /**
   *
   * @param { object } channeldef
   */
  async #openchannelsforanswer( channeldef, video = false ) {
    if( this.channels.audio ) {
      /* we have already opened a channel (probably early now answering) */
      this.channels.audio.remote( channeldef.remote )
    } else {

      await this.#openrelatedchannel( channeldef )
      if( !this.channels.audio ) {
        this.#servererror( "Failed to open channel" )
        return
      }

      /* open the video relay leg (if negotiated) before building the answer,
         so #mirroranswermedia and the webrtc decorators see its port/ssrc */
      await this.#openvideochannelifneeded( false, video )
      /* hung up while the video leg opened: there is no answer to build,
         and our audio channel has been closed under us */
      if( this.destroyedcancelledorhungup ) return

      this.sdp.local = sdpgen.create()
        .addcodecs( this.sdp.remote.selected.name )
        .setconnectionaddress( this.channels.audio.local.address )
        .setaudioport( this.channels.audio.local.port )
        .setdynamepayloadtypes( this.sdp.remote )

      this.#checkandadd2833()

      this.#mirroranswermedia()

      if( this._iswebrtc ) {
        const permedia = this.#videopermedia()
        this.sdp.local.addssrc( this.channels.audio.local.ssrc, permedia.ssrc )
          .secure( this.channels.audio.local.dtls.fingerprint, this.#getsrtpsetup( this.channels.secure.audio ) )
          .addicecandidates( this.channels.audio.local.address, this.channels.audio.local.port, this.channels.audio.local.icepwd, permedia.ice )
          .rtcpmux()
          .icelite()
      }
    }
  }

  /**
   * Per-media transport overrides for the webrtc SDP decorators when a video
   * relay leg is open. Video rides its own channel - its own ssrc, port and
   * ice password - so the answer's video m-line must advertise those rather
   * than the audio channel's (which the decorators apply by default). Returns
   * empty overrides when there is no video leg, so an audio-only answer is
   * built exactly as before.
   * @returns { object } { ssrc: {...}, ice: {...} }
   * @private
   */
  #videopermedia() {
    const v = this.channels.video
    if( !v || !v.local ) return { "ssrc": {}, "ice": {} }
    return {
      "ssrc": { "video": v.local.ssrc },
      "ice": { "video": { "port": v.local.port, "icepwd": v.local.icepwd } }
    }
  }

  /**
   * that can be used to open the new channel's node.
   *
   * @returns { Promise }
   */
  async #choosecodecforanswer( video = false ) {
    if( this._req.msg && this._req.msg.body ) {

      if( !this.sdp.remote.intersection( this.options.preferedcodecs, true ) ) {
        return this.hangup( hangupcodes.INCOMPATIBLE_DESTINATION )
      }

      const channeldef = await this.#createchannelremotedef()
      if( !channeldef )
        return this.hangup( hangupcodes.INCOMPATIBLE_DESTINATION )

      /* We might have already opened our audio when we received 183 (early). */
      await this.#openchannelsforanswer( channeldef, video )
    }
  }

  /**
   * Answer this (inbound) call and store a channel which can be used. This framework will catch and cleanup this call if this is rejected.
   * @param { object } [ options ]
   * @param { boolean } [ options.early ] - don't answer the channel (establish) but establish early media (respond to 183).
   * @param { boolean } [ options.video ] - accept the offer's video for this answer, as options.video on the call does for every answer. Used when the leg we are paired with negotiated video (#answerparent); nothing is kept once the answer is built but the video relay leg it opened.
   *
   * @return {Promise} Returns a promise which resolves if the call is answered, otherwise rejects the promise.
  */
  async answer( options = { early: false } ) {

    if( this.canceled || this.established ) return

    await this.#choosecodecforanswer( true === options.video )
    /* hung up while our channels opened: the hangup has answered the INVITE
       with its own final response, so there is nothing left to answer */
    if( this.destroyedcancelledorhungup ) return
    if( !this.channels.audio ) {
      this.#servererror( "Failed to open channel" )
      return
    }

    if( this.canceled ) return

    if( options.early ) {
      this.state.early = true

      /* The call is now progressing with early media. Cancel the ring (uac)
         timeout: a far end that delivers early media (e.g. a carrier sending
         183 Session Progress) and answers only after the ring timeout would
         otherwise be torn down with a REQUEST_TIMEOUT (487) just before it
         answers. Once the dialog is established the non-early answer path
         clears this timer via #setdialog. */
      clearTimeout( this._timers.newuac )
      delete this._timers.newuac

      this._em.emit( "call.early", this )
      callmanager.options.em.emit( "call.early", this )
    } else {

      if ( !this.sdp.local ) {
        this.#servererror( "No local SDP" )
        return
      }

      const headers = {
        "User-Agent": "project",
        "Supported": "replaces"
      }

      if( this.#timer ) {
        headers[ "Supported" ] = "replaces, timer"
        headers[ "Session-Expires" ] = `${this.#seexpire/1000};refresher=${this.#refresher}`
      }

      const dialog = await callmanager.options.srf.createUAS( this._req, this._res, {
        localSdp: this.sdp.local.toString(),
        headers
      } )

      /* createUAS resolves as our 200 is sent, so anything drachtio passed us
        in the same read has already been handled. If another leg hung us up
        meanwhile, its final response went nowhere (the 200 was already sent),
        so the dialog is the only way left to end the call. */
      if( this.destroyedcancelledorhungup ) {
        await this.#destroydialog( dialog )
        return
      }

      this.#onanswered( dialog )
    }
  }

  /**
   * Our 200 has been sent: take on the dialog it created. Keep this
   * synchronous: #answerparent mixes in the tick our answer resolves, and
   * recording waits on that mix.
   * @param { object } dialog
   */
  #onanswered( dialog ) {
    this.#setdialog( dialog )
    this.sip.tags.local = dialog.sip.localTag
    callstore.set( this )

    this.#addevents( this._dialog )
    this._em.emit( "call.answered", this )
    callmanager.options.em.emit( "call.answered", this )

    /* and a BYE that came then was emitted before we were listening for it.
       After call.answered, so listeners see answered then hangup - the order
       they get when the BYE arrives a moment later */
    this.#hungupbeforelistening( dialog )
  }

  /**
   * @param { object } e - the close event
   * @param { object } [ chan ] - the video channel that closed
   * @private
   */
  #recordvideoclose( e, chan ) {
    const v = chan || this.channels.video
    this.channels.closed.video.push( ( v && v.history )? v.history: e )
    /* only forget the leg that closed - not one that replaced it */
    if( !chan || chan === this.channels.video ) this.channels.video = undefined
  }

  /**
   * @param { object } e - the close event
   * @param { string } [ media ] - "audio" (default) or "video"
   * @param { object } [ chan ] - the (video) channel that closed
   */
  #handlechannelevclose( e, media = "audio", chan = undefined ) {
    /* channels.count is the audio channels we still expect a close event
       from, and it alone decides when the call is over: at 0 the call hangs
       up, or cleans up if it already is hanging up. A video relay leg is
       never in it (#openchannel). So:
       - a video leg closing on its own (projectrtp idle-timeout when no
         video RTP arrives - a backgrounded or recvonly guest) is recorded as
         video and forgotten, and the call carries on audio-only;
       - audio closing on its own ends the call whether or not a video leg
         is open, and the hangup closes that leg;
       - a video close the media node never answers - no event, only a
         rejected promise - holds nothing up. Counted, it left the count at 1
         for good: no cleanup, no call.destroyed, the call kept in the store. */
    if( "video" === media ) {
      this.#recordvideoclose( e, chan )
      return
    }

    if( this.channels.audio && this.channels.audio.history ) {
      this.channels.closed.audio.push( this.channels.audio.history )
    } else {
      this.channels.closed.audio.push( e )
    }

    this.channels.count--
    if ( 0 === this.channels.count ) {
      delete this.channels.audio

      if( this._state._onhangup ) {
        this._cleanup()
        return
      }

      // This will handle _cleanup() later
      // based on the above flag
      this.hangup()
    }

  }

  /**
   *
   * @param { object } e
   * @returns
   */
  #handlechannelwaiting( e ) {
    if( this._eventconstraints ) {
      const constraintkeys = Object.keys( this._eventconstraints )
      for( const k of constraintkeys ) {

        if( "object" === typeof this._eventconstraints[ k ] ) {
          /* regex */
          if( !e[ k ].match( this._eventconstraints[ k ] ) ) {
            return
          }
        } else if( this._eventconstraints[ k ] != e[ k ] ) {
          /* not a match */
          return
        }
      }
    }

    /*
    We get here if the contraints match OR it is a tel event.
    A close event will be caught on call clean up.
    */

    if( this._timers.anyevent ) clearTimeout( this._timers.anyevent )
    this._timers.anyevent = undefined

    const r = this._promises.resolve.channelevent
    this._promises.resolve.channelevent = undefined
    this._promises.reject.channelevent = undefined
    this._promises.promise.channelevent = undefined
    if( r ) r( e )
  }

  /**
    Private helper function to add events to our RTP channel.
    @param {object} e - the rtp event
    @param {string} [media] - which channel raised it, "audio" or "video"
    @param {object} [chan] - the (video) channel that raised it
    @private
  */
  _handlechannelevents( e, media = "audio", chan = undefined ) {

    try {
      this._em.emit( "channel", { "call": this, "event": e } )
    } catch ( e ) { console.trace( e ) }

    switch( e.action ) {
    case "close":
      this.#handlechannelevclose( e, media, chan )
      return
    case "telephone-event":
      this._tevent( e.event )
      break
    }

    this.#handlechannelwaiting( e )

  }

  /**
  Wait for any event of interest. DTMF or Audio (channel close, audio event etc).
  When this is extended to SIP DTMF this will be also included.

  constraints will limit the promise firing to one which matches the event we expect.
  timeout will force a firing.

  A telephone event will resolve this promise as we typically need speech to be interupted
  by the user. Note, peeking a telephone-event (i.e. DTMF) will not clear it like waitfortelevents will.
  @param { object } constraints - event to filter for from our RTP server - excluding DTMF events - these will always return
  */
  waitforanyevent( constraints, timeout = 500 ) {

    if( this.destroyed ) {
      const ourerror = Error( "Call already destroyed" )
      // @ts-ignore
      ourerror.normalandsilent = true
      throw ourerror
    }
    if ( this._promises.promise.channelevent ) return this._promises.promise.channelevent

    this._eventconstraints = constraints

    this._promises.promise.channelevent = new Promise( ( resolve, reject ) => {
      this._promises.reject.channelevent = reject
      this._promises.resolve.channelevent = resolve
    } )

    this._timers.anyevent = setTimeout( () => {

      const r = this._promises.resolve.channelevent
      this._promises.promise.channelevent = undefined
      this._promises.resolve.channelevent = undefined
      this._promises.reject.channelevent = undefined
      if( r ) r( "timeout" )
    }, timeout * 1000 )

    return this._promises.promise.channelevent
  }

  /**
   * Place the call on hold. TODO.
   */
  hold() {
    this._hold()
    if( this.state.held ) {
      this._dialog.modify( this.sdp.local.toString() )
        .catch( () => {
          if( this.destroyed ) return
          this.hangup( hangupcodes.USER_GONE )
        } )
    }
  }

  /**
   * Take a call off hold.
   */
  unhold() {
    this._unhold()
    if( !this.state.held ) {
      this._dialog.modify( this.sdp.local.toString() )
        .catch( () => {
          if( this.destroyed ) return
          this.hangup( hangupcodes.USER_GONE )
        } )
    }
  }

  /**
   * Set the sound soup for music on hold.
   * @param { object } soup - sound soup as described in projectrtp
   */
  set moh( soup ) {
    this._moh = soup
  }

  /**
   * Return the current moh
   */
  get moh() {
    if( this._moh ) {
      return this._moh
    }
    return callmanager.options.moh
  }

  /**
  * Set the sound soup for music on ringing.
  * @param { object } soup - sound soup as described in projectrtp
  */
  set ringsoup( soup ) {
    this._ringsoup = soup
  }

  /**
   * Return the current ringsoup
   * @returns { object } sound soup
   */
  get ringsoup() {
    if( this._ringsoup ) {
      return this._ringsoup
    }
    return callmanager.options.ringsoup
  }

  /**
  * Set the sound soup for music on engaged.
  * @param { object } soup - sound soup as described in projectrtp
  */
  set engagedsoup( soup ) {
    this._engagedsoup = soup
  }

  /**
   * Return the current engagedsoup
   * @returns { object } sound soup
   */
  get engagedsoup() {
    if( this._engagedsoup ) {
      return this._engagedsoup
    }
    return callmanager.options.engagedsoup
  }

  /**
  * Set the sound soup for music on unobtainable.
  * @param { object } soup - sound soup as described in projectrtp
  */
  set unobtainablesoup( soup ) {
    this._unobtainablesoup = soup
  }

  /**
     * Return the current unobtainable
     * @returns { object } sound soup
     */
  get unobtainablesoup() {
    if( this._unobtainablesoup ) {
      return this._unobtainablesoup
    }
    return callmanager.options.unobtainablesoup
  }

  /**
   * If we have been placed on hold (and it has been neotiated) then configure audio to match.
   * @param { "inactive"|"recvonly" } direction - from the other end
   * @returns { Promise } resolves on timeout or when unmix happens
   * @private
   */
  _hold( direction = "inactive" ) {

    if( this.state.held ) return
    this.state.held = true

    const ourpromises = []

    const d = { "send": false, "recv": false }
    if( "recvonly" == direction ) d.send = true

    if( this.channels.audio ) {
      this.channels.audio.unmix()
      ourpromises.push( this.waitforanyevent( { "action": "mix", "event": "finished" }, 0.5 ) )
      this.channels.audio.direction( d )
    }

    this.sdp.local.setaudiodirection( direction )
    /* video holds with the audio: our live video m-line takes the same
       direction (a hold answer then mirrors the offer's own video direction,
       see #handlehold), and the relay legs leave their pairing so neither
       camera keeps flowing to the other party - as audio is unmixed */
    this.sdp.local.setvideodirection( direction )
    this.#unmixvideo()
    /* and our leg stops receiving, as the audio channel does. A held far end
       stops its camera, and projectrtp closes a leg that is still receiving
       after 20 s without video (its idle limit): without this a hold of more
       than 20 s lost the video leg for the rest of the call. A leg told not
       to receive is spared that limit but not the media node's hard one: it
       is closed once it has been open 2 h, counted from when it opened and
       not from the hold, as a held audio channel is. The call then carries
       on audio-only. */
    this.#helddirection = d
    this.#videodirection( d )

    const other = this.other
    if( other ) other.#unmixvideo()
    if( other && other.channels.audio ) {
      other.channels.audio.unmix()
      ourpromises.push( other.waitforanyevent( { "action": "mix", "event": "finished" }, 0.5 ) )
      other.channels.audio.play( this.moh )
    }

    this._em.emit( "call.hold", this )
    callmanager.options.em.emit( "call.hold", this )

    return Promise.all( ourpromises )
  }

  /**
    Same as _hold.
    @private
  */
  _unhold() {
    if( !this.state.held ) return
    this.state.held = false

    if( this.channels.audio )
      this.channels.audio.direction( { "send": true, "recv": true } )
    this.sdp.local.setaudiodirection( "sendrecv" )
    this.sdp.local.setvideodirection( "sendrecv" )
    this.#helddirection = undefined
    this.#videodirection( { "send": true, "recv": true } )

    const other = this.other
    if( other && other.channels.audio && this.channels.audio ) {
      this.channels.audio.mix( other.channels.audio )
      /* and re-pair the video relay legs _hold took apart */
      this.#mixvideo( other )

      this._em.emit( "call.mix", this )
      callmanager.options.em.emit( "call.mix", this )
      other._em.emit( "call.mix", other )
      callmanager.options.em.emit( "call.mix", other )
    }

    this._em.emit( "call.unhold", this )
    callmanager.options.em.emit( "call.unhold", this )
  }

  /**
    As part of the transfer flow a subscription is implied during a transfer which we must update the transferee.
    @private
  */
  async _notifyreferfail( id ) {

    let idstr = ""
    if( id ) {
      idstr = ";id=" + id
    }

    const opts = {
      "method": "NOTIFY",
      "headers": {
        "Event": "refer" + idstr,
        "Subscription-State": "terminated;reason=error",
        "Content-Type": "message/sipfrag;version=2.0"
      },
      "body": "SIP/2.0 400 Ok\r\n"
    }

    try {
      await this._dialog.request( opts )
    } catch( e ) {
      /* silent */
    }
  }

  /**
    As part of the transfer flow a subscription is implied during a transfer which we must update the transferee.
    @private
  */
  async _notifyrefercomplete( id ) {

    let idstr = ""
    if( id ) {
      idstr = ";id=" + id
    }

    const opts = {
      "method": "NOTIFY",
      "headers": {
        "Event": "refer" + idstr,
        "Subscription-State": "terminated;reason=complete",
        "Content-Type": "message/sipfrag;version=2.0"
      },
      "body": "SIP/2.0 200 Ok\r\n"
    }

    try {
      await this._dialog.request( opts )
    } catch( e ) {
      /* silent */
    }
  }

  /**
    As part of the transfer flow a subscription is implied during a transfer which we must update the transferee.
    @private
  */
  async _notifyreferstart( id ) {

    let idstr = ""
    if( id ) {
      idstr = ";id=" + id
    }

    const opts = {
      "method": "NOTIFY",
      "headers": {
        "Event": "refer" + idstr,
        "Subscription-State": "active;expires=60",
        "Content-Type": "message/sipfrag;version=2.0"
      },
      "body": "SIP/2.0 100 Trying\r\n"
    }

    try{
      await this._dialog.request( opts )
    } catch( e ) {
      /* silent */
    }
  }

  /**
    Send out pre-modified SDP to get the audio to the new location.
    This method might be use, but there are problems - so when it is used
    it can be re-written but should use a mthod to create a codec - which is the
    same as used elsewhere. If a bond has been attached to the call, we will
    try to reuse an existing channel.
    @param { object } [ newchannel ]
    @private
  */
  async reinvite( newchannel ) {

    if ( newchannel )
      this.channels.audio = newchannel

    /* make sure our SDP is up to date */
    this.#configurelocalsdp()

    const requestoptions = {}
    requestoptions.method = "INVITE"
    if( this.sdp.local ) {
      requestoptions.body = this.sdp.local.toString()
    }

    this.#configcalleridfornewuac()

    let remoteresponse
    try {
      remoteresponse = await this._dialog.request( { ...this.options, ...requestoptions } )
    } catch( e ) {
      /* silent */
    }

    if( this.destroyed ) return

    /* a re-INVITE that fails leaves the session as it was (RFC 3261 14.1) */
    const status = remoteresponse?.msg?.status
    if( !( 200 <= status && 300 > status ) ) return
    if( !remoteresponse.msg.body ) return

    /* the channel was opened with this codec */
    const inuse = this.sdp.remote?.selected?.name

    this.sdp.remote = sdpgen.create( remoteresponse.msg.body )

    /* select a codec, as when the call was set up, so a later move to another node can
    open its channel. Keep the one in use if the answer still has it. intersection only
    selects a codec from the list we pass that the answer also has, so never one we
    don't support. */
    if( !inuse || !this.sdp.remote.intersection( inuse, true ) )
      this.sdp.remote.intersection( this.options.preferedcodecs, true )

    this.sdp.remote.setdynamepayloadtypes( this.sdp.local )

    /* and apply the re-answer to our video relay leg: the far end may have
       moved (new address, port or DTLS), or declined video this time -
       then the leg is closed. Here, after the 2xx check above, so a failed
       re-INVITE's body (a 488's SDP) never re-points or closes a live leg */
    await this.#adoptanswervideo()
  }

  /**
   * Mix two calls. If the two calls are on a different node
   * the other call is bonded and reinvited.
   * @param { call } othercall - our call object which is early
   * @param { boolean } [ sendreinvite=true ] Auto send reinvite if the channel is modified
   */
  async mix( othercall, sendreinvite=true ) {
    if( !othercall.channels.audio ) return
    if( !this.channels.audio ) return

    await this.#mixdifferentnode( othercall, sendreinvite )
    await this.channels.audio.mix( othercall.channels.audio )

    /* bridge the video relay legs too when both sides have one - video is
       relayed leg-to-leg exactly like audio (VIDEO-WAITING-ROOM). The relay
       cannot transcode, so only when both legs fixed the SAME codec: two legs
       negotiated independently and then adopted-and-mixed (queues, ring
       groups) may have settled on different ones, and bridging those renders
       nothing - stay audio-only instead. */
    await this.#mixvideo( othercall )

    this._em.emit( "call.mix", this )
    callmanager.options.em.emit( "call.mix", this )
    othercall._em.emit( "call.mix", othercall )
    callmanager.options.em.emit( "call.mix", othercall )

    this.epochs.mix = Math.floor( +new Date() / 1000 )
    othercall.epochs.mix = Math.floor( +new Date() / 1000 )

    this.counters.mixes += 1
    othercall.counters.mixes += 1
  }

  /**
   * hangs up and throws exception to get out
   * @param { string } reason
   */
  #servererror( reason ) {
    this.hangup( hangupcodes.SERVER_ERROR )
    this.errors.push( { now: +new Date(), reason } )

    const ourerror = Error( reason )
    // @ts-ignore
    ourerror.normalandsilent = true
    throw ourerror
  }

  /**
   *
   * @param { call } othercall
   * @param { boolean } [ sendreinvite=true ] Auto send reinvite if the channel is modified
   * @returns { Promise }
   */
  async #mixdifferentnode( othercall, sendreinvite ) {

    if( !othercall.channels.audio.connection ) return
    if( !othercall.channels.audio.connection.instance ) return

    if( !this.channels.audio.connection ) return
    if( !this.channels.audio.connection.instance ) return

    if( othercall.channels.audio.connection.instance == this.channels.audio.connection.instance ) return

    /* this will be based on the remote SDP from the origional - TODO we need to test if the new remote SDP changes */
    const channeldef = await othercall.#createchannelremotedef()

    const oldchannel = othercall.channels.audio
    const newchannel = await this.#openchannel( channeldef, othercall )
    if( !newchannel ) {
      this.#servererror( "Failed to open channel" )
      return
    }

    // eslint-disable-next-line require-atomic-updates
    othercall.channels.audio = newchannel

    /* othercall's video relay leg sits on its old node with its audio. It
       must move too: projectrtp cannot relay between nodes, and the reinvite
       below offers our node's DTLS fingerprint for every m-line. */
    const oldvideo = othercall.channels.video
    if( oldvideo ) {
      const newvideo = await this.#rehomevideo( othercall )
      /* as #openvideochannelifneeded: othercall's hangup may have run in
         the turn it took the new leg to reach us. The rest still runs: the
         old audio channel and video leg are ours to retire either way. */
      if( othercall.destroyed ) closequietly( newvideo, "video leg opened after hangup" )
      // eslint-disable-next-line require-atomic-updates
      else othercall.channels.video = newvideo
    }

    othercall.bond( this )
    if( sendreinvite ) await othercall.reinvite()

    await oldchannel.unmix()
    oldchannel.close()

    await othercall.#retirevideo( oldvideo )
  }

  /**
   * Retire a video relay leg that has been replaced (or dropped) - after
   * the reinvite, as the old audio channel is - and monitor its successor.
   * @param { object } [ oldvideo ]
   * @private
   */
  async #retirevideo( oldvideo ) {
    if( !oldvideo ) return
    try{ await oldvideo.unmix() } catch( e ) { /* best effort */ }
    closequietly( oldvideo, "re-homed video leg" )
    this.#startvideomonitor()
  }

  /**
   * Open a replacement for othercall's video relay leg on OUR node (see
   * #mixdifferentnode): a relay leg pointed where the old one was, with the
   * same pinned codec. The reinvite that follows offers its port (and our
   * node's DTLS fingerprint), and the re-answer re-points it
   * (#adoptanswervideo). When that cannot be done safely - we carry no video
   * of our own to bridge it to, the two legs never agreed on one codec, we
   * do not know where the old leg pointed, or our node opens no relay leg -
   * video is dropped for othercall instead (undefined): the reinvite then
   * disables its video m-line with port 0 rather than offering a leg whose
   * DTLS lives on the other node.
   * @param { call } othercall
   * @returns { Promise< object | undefined > } the new leg
   * @private
   */
  async #rehomevideo( othercall ) {
    const remote = othercall.#videoremote
    if( !this.channels.video || !this.#samevideocodec( othercall ) || !remote ) {
      console.error( "cannot move the video relay leg to the other projectrtp node - dropping video on this call" )
      return
    }

    /* opened and checked as any video leg is - a relay, and closed if
       othercall hangs up while it opens or is probed (#openrelayleg) */
    const newvideo = await this.#openrelayleg( { "relay": true, remote }, othercall )
    if( !newvideo && !othercall.destroyed )
      console.error( "no relay leg on the other projectrtp node - dropping video on this call" )
    /* a leg opens sending and receiving. othercall on hold is sending us no
       video, so its new leg would idle-close after 20 s: tell it what the
       leg it replaces was told (_hold). Unhold sets it receiving again. */
    if( othercall.#helddirection ) othercall.#videodirection( othercall.#helddirection, newvideo )
    return newvideo
  }

  /**
    Mix two calls. If the two calls are on a different node
    the second call is bonded and reinvited.
    @param { object } channeldef - our call object which is early
    @param { call } [ bindcall ] - the call which will own the channel
    @param { string } [ media ] - "audio" (default) or "video"; projectrtp's
      close event does not say which channel closed, so the callback carries it
  */
  async #openchannel( channeldef, bindcall, media = "audio" ) {

    try {
      let chan
      let bind
      if( bindcall ) bind = bindcall
      else bind = this

      /* a video leg's events carry the leg itself: a re-homed call has two
         (#mixdifferentnode), and the old one's close must not forget the new */
      const opened = {}
      const cb = ( "video" === media )?
        ( e ) => bind._handlechannelevents( e, "video", opened.chan ):
        bind._handlechannelevents.bind( bind )

      /* every video relay leg - offer, answer or a cross-node replacement -
         is opened with the limits of the call that owns it, the same ones
         its SDP advertises */
      if( "video" === media ) channeldef = { ...channeldef, "relaylimits": bind.#videolimits() }

      if ( this.channels.audio ) {
        chan = await this.channels.audio.openchannel( channeldef, cb )
      } else {
        chan = await projectrtp.openchannel( channeldef, cb )
      }
      opened.chan = chan

      /* audio only - see #handlechannelevclose */
      if( "video" !== media ) bind.channels.count++

      return chan
    } catch( e ) {
      if( this.channels.audio )
        console.trace( "problem opening channel on related channel", e )
      else
        console.trace( "problem opening channel on prtp", e )
    }
  }

  /**
   *
   * @param { object } req
   * @param { object } res
   * @returns
   */
  #getreferedto( req, res ) {

    if( !req.has( "refer-to" ) ) {
      res.send( 400, "Bad request - no refer-to" )
      return
    }

    const referto = req.getParsedHeader( "refer-to" )
    const parsedrefuri = parseuri( referto.uri )

    if( !parsedrefuri || !parsedrefuri.user ) {
      res.send( 400, "Bad request - no refer-to user" )
      return
    }

    if( !parsedrefuri.host ) {
      res.send( 400, "Bad request - no refer-to host" )
      return
    }

    return referto
  }

  #getsdpformodify( req ) {
    const sdp = sdpgen.create( req.msg.body )

    this.#parsesrtpsetup( sdp )
    const media = sdp.getmedia()

    let ip
    if( sdp && sdp.sdp && sdp.sdp.connection && sdp.sdp.connection.ip ) {
      ip = sdp.sdp.connection.ip
    }

    return { media, ip, sdp }
  }

  /**
   * An in-dialog re-offer (re-INVITE) has arrived: reshape our local SDP so
   * the answer carries every m-line the offer does, in its order (RFC 3264
   * 8.3) - a re-offer may add video or a screen share, and answering it with
   * the old local SDP (fewer m-lines) is invalid. We carry what we already
   * carry: audio, and video only while our relay leg is up (the offer's
   * relay video m-line, see sdp.getrelayvideo); anything else is rejected
   * with port 0. No new relay leg is opened for video added mid-call.
   *
   * The relay leg is not re-pointed at the re-offer's video address: the
   * relay latches onto the address authenticated media arrives from, as the
   * audio channel is left alone here too. Its payload type is another
   * matter - see #followreofferedvideopt.
   * @param { object } req
   * @param { object } offer - the re-offer, an sdpgen object
   * @returns { string | undefined } the direction our video m-line takes in
   *   the answer (mirroring the offer's, RFC 3264 6.1), undefined when we
   *   carry no video
   * @private
   */
  #answerreoffer( req, offer ) {
    if( !this.sdp.local || !offer || !req.msg || !req.msg.body ) return

    try {
      this.#mirroranswermedia( offer )
    } catch( e ) {
      console.trace( e )
      return
    }

    if( !this.sdp.local.sdp.media.some( ( m ) => "video" === m.type && 0 !== m.port ) ) return
    this.#followreofferedvideopt( offer )
    return answervideodirection( offer, this.#commonvideocodec )
  }

  /**
   * A re-offer may carry our (pinned) video codec under a different payload
   * type than before. Our answer mirrors the offer's PT, so the far end then
   * sends - and expects to receive - that PT, while the relay leg still
   * declares the old one: projectrtp drops the stream as ptdropped (and
   * reads no frame sizes for maxfs). So when the PT the answer accepted (the
   * same chooser as #createvideochandef and mirrormedia) differs from the
   * leg's, the leg's codec/codecs are replaced.
   *
   * Without a DTLS restart: projectrtp's remote() only (re)starts the DTLS
   * handshake when the remote it is given carries a dtls block; without one
   * it replaces the PT map and the address and leaves the handshake, the
   * SRTP keys and the leg's fail-closed secure flag as they are. So the
   * block is left out - the far end's fingerprint and setup are a transport
   * matter this does not touch. The address given is the one the leg was
   * pointed at before (not the re-offer's): remote() resets the send address
   * to it, and the relay re-latches onto the far end's actual address with
   * its next authenticated packet, as it did after the first remote().
   * Nothing happens while the PT is unchanged, so an ordinary re-INVITE
   * (session refresh, hold) never touches the leg.
   * @param { object } offer - the re-offer, an sdpgen object
   * @private
   */
  #followreofferedvideopt( offer ) {
    const previous = this.#videoremote
    // @ts-ignore
    const chan = this.channels.video
    if( !chan || !previous ) return

    const wanted = this.#commonvideocodec
    const vm = offer.getrelayvideo( wanted )
    const chosen = vm? sdpgen.choosevideocodec( vm, wanted ): undefined
    if( !chosen ) return

    const codecs = { [ chosen.codec.toLowerCase() ]: chosen.payload }
    if( String( previous.codec ) === String( chosen.payload ) &&
        JSON.stringify( previous.codecs ) === JSON.stringify( codecs ) ) return

    const remote = { ...previous, "codec": chosen.payload, codecs }
    delete remote.dtls
    try {
      chan.remote( remote )
    } catch( e ) {
      console.trace( e )
      return
    }
    /* the leg's DTLS is as it was, so the record keeps its dtls block */
    this.#videoremote = { ...previous, "codec": chosen.payload, codecs }
  }

  /**
   * We receive a modify to a dialgue (re-invite) and it looks like a hold
   * @param { string } direction
   * @param { object } res
   * @returns { boolean }
   */
  #handlehold( direction, res, videodirection ) {

    if( "inactive" !== direction && "sendonly" !== direction ) return false

    if( "sendonly" === direction ) this._hold( "recvonly" )
    else this._hold( direction )
    if( videodirection ) this.sdp.local.setvideodirection( videodirection )

    res.send( 200, {
      "headers": {
        "Subject" : "Call on hold",
        "User-Agent": "project",
        "Allow": "INVITE, ACK, CANCEL, OPTIONS, BYE, REFER, NOTIFY",
        "Supported": "replaces"
      },
      "body": this.sdp.local.toString()
    } )

    return true
  }

  /**
   * We receive a request to unhold.
   * @param { string | undefined } direction undefined is the same as "sendrecv"
   * @param { object } res
   * @returns { boolean }
   */
  #handleoffhold( direction, res, videodirection ) {
    if( direction && "sendrecv" !== direction ) return false

    this._unhold()
    if( videodirection ) this.sdp.local.setvideodirection( videodirection )
    res.send( 200, {
      "headers": {
        "Subject" : "Call off hold",
        "User-Agent": "project"
      },
      "body": this.sdp.local.toString()
    } )

    return true
  }

  /**
   * Allow a good margin of error - but hangup if we have disappeared
   */
  #hasseexpiredexpired() {

    const now = +new Date()
    if( ( now - this.#expirelasttouch ) > ( this.#seexpire * 2 ) ) {
      this.hangup( hangupcodes.USER_GONE )
      return true
    }
    return false
  }

  /**
   *
   */
  #checkthischannelforwebrtcdirection() {
    if( !this._iswebrtc ) return
    if( !this.channels?.audio ) return

    /* we are sending invite so we MUST offer be actpass */
    this.channels.secure.audio.offer = true
    this.sdp.local
      .secure( this.channels.audio.local.dtls.fingerprint, this.#getsrtpsetup( this.channels.secure.audio ) )
  }

  /**
   * Has the far end already hung up this dialog - before we were listening
   * for it? If so, hang up now exactly as the "destroy" listener would have.
   *
   * drachtio-srf adds a dialog to its table and hands it to us through a
   * promise, so our code after the await runs a microtask later. srf handles
   * every message that arrived in the same read from the drachtio server
   * before that microtask runs. A BYE which arrives in the same read as the
   * confirmation of our 200 OK (a caller who hangs up the instant we answer,
   * or any hangup while our event loop was busy) is therefore answered by srf
   * and emitted as "destroy" on a dialog nobody is listening to yet. The same
   * goes for a callee whose BYE arrives while we are still awaiting the steps
   * between createUAC resolving and #addevents. Without this check the BYE is
   * lost for good: this leg stays up, its other leg is never told, and the
   * call only ends when the session timer or rtp idle timer notices.
   *
   * srf sets dialog.connected to false when it handles the BYE (and when we
   * destroy the dialog ourselves, which _state._hangup covers).
   *
   * @param { object } dialog
   * @returns { boolean } true if the dialog had already gone
   */
  #hungupbeforelistening( dialog ) {
    if( !dialog || false !== dialog.connected ) return false
    if( this._state._hangup || this._state._onhangup ) return true

    this._onhangup( "wire" ).catch( ( e ) => console.trace( e ) )
    return true
  }

  /**
   * Add events for the drachtio dialog object that this object requires.
   * Follow with #hungupbeforelistening - the far end may already have gone.
   * @param { object } dialog
  */
  #addevents( dialog ) {

    /* Drachtio doesn't appear to have finished SE support, i.e. it sends
    a regular INVITE when we set the Supported: timer and Session-Expires headers
    but it doesn't appear to indicate to us when it does fail. It most cases our
    RTP stall timer will kick in first, but if a call is placed on hold followed
    by AWOL... My new startegy is we perform teh reinvite - if we are the refresher
    which should refresh any timer in Drachtio - and we check for revites and timeouts. */
    this._timers.seinterval = setInterval( async () => {

      try {
        if( this.destroyed || this.#hasseexpiredexpired() ) {
          clearInterval( this._timers.seinterval )
          return
        }

        if( this.#refresher !== this.type ) return
        if( "function" != typeof dialog.request ) return

        this.#checkthischannelforwebrtcdirection()

        const opts = {
          method: "INVITE",
          body: this.sdp.local.toString(),
          headers: this.options.headers
        }

        const res = await dialog.request( opts )

        if( this.destroyed ) return
        if( 200 != res.msg.status ) {
          this.hangup( hangupcodes.USER_GONE )
          return
        }

        this.#expirelasttouch = +new Date()

      } catch( e ) {
        console.trace( e )
      }

    }, this.#seexpire * 0.45 )
    this.#expirelasttouch = +new Date()

    dialog.on( "destroy", ( /* req */ ) => {
      if( this._state._hangup ) return
      this._onhangup( "wire" )
    } )

    dialog.on( "info", async ( req, res ) => {
      if( "application/dtmf-relay" === req.get( "Content-Type" ).toLowerCase() &&
            0 < parseInt( req.get( "content-length" ) ) ) {

        const matches = req.msg.body.match( /Signal=(.+?)/i )
        if( !matches || !Array.isArray( matches ) || 2 > matches.length ) return res.send( 415, "Badly formated SIP INFO" )

        const digit = matches[ 1 ]
        this._tevent( digit )
        const other = this.other
        if( other && other.channels.audio ) {
          other.channels.audio.dtmf( digit )
        }

        try {
          this._em.emit( "channel", { "call": this, "event": { action: "telephone-event", event: digit, source: "sip-info" } } )
        } catch ( e ) { console.trace( e ) }

        return res.send( 200 )
      }

      return res.send( 415, "Unsupported Media Type" )
    } )

    dialog.on( "modify", ( req, res ) => {
      //  The application must respond, using the res parameter provided.
      this.#expirelasttouch = +new Date()
      if( "INVITE" !== req.msg.method ) return

      const sdp = this.#getsdpformodify( req )

      /* answer every m-line the re-offer carries (RFC 3264 8.3) - it may add
         video or a screen share - and give our video the direction that
         mirrors the offer's (RFC 3264 6.1) */
      const videodirection = this.#answerreoffer( req, sdp.sdp )

      if( this._iswebrtc && this.channels?.audio ) {
        this.channels.secure.audio.offer = false

        this.sdp.local
          .secure( this.channels.audio.local.dtls.fingerprint,
            this.#getsrtpsetup( this.channels.secure.audio ) )
      }

      /* this was tested against jssip - which I don't think is correct. It was sending us
      sendonly when placing the call on hold. It didn't change the connection IP (although it did set the rtcp connection ip to 0.0.0.0!). */
      let d = sdp.media.direction
      if( "0.0.0.0" === sdp.ip ) d = "inactive"

      if( this.#handlehold( d, res, videodirection ) ) return
      if( this.#handleoffhold( d, res, videodirection ) ) return
      if( videodirection ) this.sdp.local.setvideodirection( videodirection )

      /* Unknown - but respond to keep the call going */
      res.send( 200, {
        "headers": {
          "Subject" : "Ok",
          "User-Agent": "project"
        },
        "body": this.sdp.local.toString()
      } )

    } )


    dialog.on( "refer", async ( req, res ) => {
      try {
        this.#expirelasttouch = +new Date()
        /*
          We only support the xfer of 2 legged calls. The xfered call will pick up
          the auth from the transferee. For example, inbound anonymous call, gets handled
          by user 1. User 1 then refers - to internal extension, so this can has now been
          authed by user 1 - so has access to internal extenions.
        */
        this._req = req
        this._res = res

        /* Auth the request - todo make a way of allow un authed refer - but we should nudge to secure */
        let signer
        if( this.referauthrequired ) {
          /* #authrefer has answered a REFER it challenged or refused. A
            challenged REFER's transfer is run by the REFER that answers the
            challenge, when it comes back through here. */
          const authed = await this.#authrefer( req, res )
          if( !authed ) return
          signer = authed.signer
        }

        /* Whether or not it needed auth, a REFER never transfers a call that
          has ended or is hanging up. */
        if( this.#refuseifending( res ) ) return

        const referto = this.#getreferedto( req, res )
        if( !referto ) return

        /*
        Example refer to fields
        Refer-To: sip:alice@atlanta.example.com

        Refer-To: <sip:bob@biloxi.example.net?Accept-Contact=sip:bobsdesk.
              biloxi.example.net&Call-ID%3D55432%40alicepc.atlanta.example.com>

        Refer-To: <sip:dave@denver.example.org?Replaces=12345%40192.168.118.3%3B
                  to-tag%3D12345%3Bfrom-tag%3D5FFE-3994>

        Refer-To: <sip:carol@cleveland.example.org;method=SUBSCRIBE>
        */

        /* getParsedHeader doesn't appear to parse tags in uri params */
        const replacesuri = decodeURIComponent( referto.uri )
        const replaces = replacesuri.match( /replaces=(.*?)(;|$)/i )

        if( null !== replaces ) {
          await this._runattendedxfer( req, res, replaces, replacesuri, signer )
          return
        }

        await this._runblindxfer( req, res, referto )
      } catch( e ) {
        console.trace( e )
        /* a REFER whose handling threw (userlookup, say) still gets a final
           response, or the phone resends it until its transaction times out */
        if( !res.finalResponseSent ) res.send( 500 )
      }

    } )
  }

  /**
  We have authed, parsed the headers and decided we have been asked to perform
  a blind xfer on the other leg.
  @private
  */
  async _runblindxfer( req, res, referto ) {
    try {
      const othercall = this.other
      if( !othercall ) return res.send( 400, "We have no-one to refer" )

      othercall.state.refered = true

      this.detach()

      this._unhold()
      othercall._unhold()

      const ourpromises = []
      if( this.channels.audio ) {
        this.channels.audio.unmix()
        ourpromises.push( this.waitforanyevent( { "action": "mix", "event": "finished" }, 0.5 ) )
      }
      if( othercall.channels.audio ) {
        othercall.channels.audio.unmix()
        ourpromises.push( othercall.waitforanyevent( { "action": "mix", "event": "finished" }, 0.5 ) )
      }
      this.#unmixvideo()
      othercall.#unmixvideo()

      await Promise.all( ourpromises )

      if( othercall.channels.audio && this.moh ) othercall.channels.audio.play( this.moh )

      res.send( 202 )
      await this._notifyreferstart()

      othercall.referingtouri = referto.uri
      othercall.referedby = this
      othercall._em.emit( "call.referred", othercall )
      callmanager.options.em.emit( "call.referred", othercall )
      await this._notifyrefercomplete()

      /* As part of the call flow the client will send us a hangup next - so only set the cause */
      //this._sethangupcause( "wire", hangupcodes.BLIND_TRANSFER )
      await this.hangup( hangupcodes.BLIND_TRANSFER )

    } catch ( e ) {
      console.trace( e )
    }
  }

  /**
   * For 3-legged attended xfer
   * @param { object } b_1 - legb
   * @param { object } b_2 - lega
   * @param { object } req
   * @param { object } res
   * @returns
   */
  async #handle3leggedxfer( b_1, b_2, req, res ) {
    await b_2._runblindxfer( req, res, { "uri": "sip:" + b_1.destination.user + "@" + b_1.destination.host } )
    if( b_1.channels.audio ) {
      b_1.channels.audio.unmix()
      await b_1.waitforanyevent( { "action": "mix", "event": "finished" }, 0.5 )
    }
    b_1.#unmixvideo()
    b_1.hangup( hangupcodes.ATTENDED_TRANSFER )
  }

  /**
  Attended xfers have 4 calls. 2 pairs.
  a_1 -> b_1
  b_2 -> c_1

  b wants to connect a and c and then step out of the way
  where b_2 is the active call and b_1 is the one b placed on hold
  therefore b_2 = this. Thus, a_1 is the call that receives the REFER
  and will be transferred to c_1 (c_1 callid present in replaces header)

  It is also pottential this could be requested
  a_1 -> b_1
  b_2 <- c_1

  or

  a_1 <- b_1
  b_2 -> c_1

  or

  a_1 <- b_1
  b_2 <- c_1

  ends up with
  a_1 - c_1

  An attended transfer could also go to an application - not other call:
  a_1 <- b_1
  b_2 - conference

  ends up with
  a_1 - conference

  @param { object } [ signer ] - the user who signed the REFER ({ username, realm }), if it was authed: b_1 must be theirs
  @private
  */
  // We might break this function up in the future, but for now it is a complex
  // process - so ignore for now.
  // eslint-disable-next-line complexity
  async _runattendedxfer( req, res, replaces, replacesuri, signer ) {
    const totag = replacesuri.match( /to-tag=(.*?)(;|$)/i )
    const fromtag = replacesuri.match( /from-tag=(.*?)(;|$)/i )

    /* RFC 3891 requires all three - and .match returns null rather than a short
       array when a tag is absent, so these must be checked before .length is
       read. Without the null tests this guard throws on exactly the malformed
       input it exists to reject, and the throw is swallowed by the catch in
       dialog.on( "refer" ) - leaving the transferor with no response at all. */
    if( !replaces || !totag || !fromtag ||
        3 > replaces.length || 3 > totag.length || 3 > fromtag.length ) {
      res.send( 400, "Bad call reference for replaces" )
      return
    }

    let b_1
    try {
      const searchfor = { "callid": replaces[ 1 ], "tags": { "local": totag[ 1 ], "remote": fromtag[ 1 ] } }
      b_1 = await callstore.getbycallid( searchfor )
    } catch( e ) {
      console.trace( e )
      res.send( 400, e )
      return
    }

    if( !b_1 ) return res.send( 400, "No call matches that call id" )
    /* A REFER signed by a user replaces a call of that user's alone.
       Replaces names a call by its Call-ID and tags, which anyone who has
       seen the call's SIP knows: a REFER signed by one user could otherwise
       take over another's call. */
    if( signer && !b_1.#belongsto( signer ) ) return res.send( 403 )
    if( !b_1.sdp.remote ) return res.send( 400, "No remote sdp negotiated (b_1)!" )
    const b_2 = this /* so we can follow the above terminology */

    const c_1 = b_2.other
    if( !c_1 ) return res.send( 400, "No call to transfer!" )

    const a_1 = b_1.other
    if( !a_1 ) return await this.#handle3leggedxfer( b_1, b_2, req, res)

    const bothestablished = [ a_1, c_1 ].every( ( call ) => call.state.established )

    const allcalls = [ a_1, b_1, b_2, c_1 ]
    const callswithaudio = allcalls.filter(
      ( call ) => call?.channels?.audio
    )

    for( const call of allcalls ) {
      call.detach()
      call._unhold()
    }

    for( const call of callswithaudio ) {
      call.channels.audio.unmix()
    }

    /* and the video relay legs, so a_1 and c_1 re-pair as a new 2-party
       relay group instead of joining b's */
    for( const call of allcalls ) {
      call.#unmixvideo()
    }

    await Promise.all(
      callswithaudio.map( ( call ) =>
        call.waitforanyevent( { action: "mix", event: "finished" }, 0.5 )
      )
    )

    await new Promise( ( resolve ) => {
      res.send( 202, "Refering", {}, ( /* err, response */ ) => {
        resolve()
      } )
    } )

    /*
    TODO - this is wrong. If we want to include this - it is not the REFER CSEQ that jssip
    is looking for - it is the cseq of the INVITE.
    const id = this._req.get( "cseq" ).match( /(\d+)/ )[ 0 ]
    Leave out for now - as this works for us.
    */
    try {
      await b_2._notifyreferstart()
    } catch( e ) {
      console.trace( e )
      b_2._notifyreferfail()
      return
    }

    /* Link logically */
    a_1.adopt( c_1 )

    /* a_1 will receive the reinvite if on a different node - don't send reinvite */
    if( bothestablished ) {
      await c_1.mix( a_1, false )
      /* update the caller id on the call (and SDP if the channel changed) */
      /* TODO this reinvite should contain refered-by and replaces headers */
      await a_1.reinvite()
    } else {
      if( !a_1.state.established && c_1?.channels?.audio ) c_1.channels.audio.play( c_1.ringsoup )
      if( !c_1.state.established && a_1?.channels?.audio ) a_1.channels.audio.play( a_1.ringsoup )

      /* let the receiver know about the changes */
      a_1.once( "call.answered", async () => {
        /* nobody waits on this listener, so nothing it starts may reject:
           either call can have gone by the time a_1 is answered */
        try {
          await c_1.mix( a_1, false )
          await a_1.reinvite()
        } catch( e ) {
          console.trace( e )
        }
      } )
    }

    await b_2._notifyrefercomplete()

    a_1.state.refered = true

    this.hangup_cause = Object.assign( { "src": "wire" }, hangupcodes.ATTENDED_TRANSFER )
    b_1.hangup( hangupcodes.ATTENDED_TRANSFER )

    a_1._em.emit( "call.updated", a_1 )
    callmanager.options.em.emit( "call.updated", a_1 )

    c_1._em.emit( "call.updated", c_1 )
    callmanager.options.em.emit( "call.updated", c_1 )
  }

  /**
   * The remote SDP's m-line of a type: for audio the one in use (a disabled
   * first audio m-line is not it - see sdp.liveaudio), otherwise the first.
   * @param { string } mediatype
   * @returns { object | undefined }
   * @private
   */
  #remotemedia( mediatype ) {
    if( "audio" === mediatype ) return this.sdp.remote.liveaudio()
    return this.sdp.remote.sdp.media.find( ( m ) => mediatype === m.type )
  }

  /**
   * Obtain IP address from SDP - including looking at candidates if required
   * @param { boolean } parsecandidates - check the candidates in sdp also
   * @param { string } [ mediatype ] - "audio" (default) or "video"
   * @param { object } [ mline ] - the (video) m-line to target
   * @returns { Promise< object | undefined  > }
   */
  async #getremotetarget( parsecandidates, mediatype = "audio", mline = undefined ) {

    const target = ( "video" === mediatype )?
      this.sdp.remote.getvideo( mline ): this.sdp.remote.getaudio()
    if( !target ) return
    if( !parsecandidates ) return target

    /* the m-line's candidates, wherever it sits in the offer */
    const audiomedia = mline || this.#remotemedia( mediatype )

    if( audiomedia && Array.isArray( audiomedia.candidates ) ) {
      let candidates = audiomedia.candidates
      if( 0 < candidates.length ) {
        if( callmanager.options.ignoreipv6candidates ) {
          candidates = candidates.filter( ( c ) => {
            const ismatch = net.isIPv6( c.ip )
            return !ismatch
          } )
        }

        /* ICE Lite: prefer srflx/relay over host candidates as host
           candidates may be unreachable RFC1918 addresses behind NAT */
        const nonhost = candidates.filter( ( c ) => "host" !== c.type )
        if( 0 < nonhost.length ) candidates = nonhost

        candidates.sort( ( l, r ) => { return r.priority - l.priority } )
        target.port = candidates[ 0 ].port

        await new Promise( ( resolve ) => {
          dns.lookup( candidates[ 0 ].ip, ( err, result ) => {
            if( !err ) target.address = result
            resolve()
          } )
        } )
      }
    }

    return target
  }

  /**
   * I cannot figure out these rules - after reading RFC 3264 and 4145
   * I have fixed it like this as this is required by Chrome - but I am unsure why it is demanding this
   * This is for our local SDP - i.e. from our perspective.
   * @param { object } secure - the secure object i.e. this.channels.secure.audio
   * @returns { "passive" | "active" | "actpass" }
   */
  #getsrtpsetup( secure ) {
    if( secure.offer ) {
    // We’re the offerer; RFC says use actpass, but DO NOT reset dtlscontroller
      secure.offer = false
      return "actpass"
    }

    // Answer or in-dialog SDP
    return secure.dtlscontroller ? "active" : "passive"
  }

  /**
   * Parses our remote SDP to decide if we are the controller or not.
   * TODO - parse SDP for other streams.
   * @param { object } [ sdp ] - the sdp object - or leave if use our remote
   * @returns
   */
  #parsesrtpsetup(sdp) {
    if( !sdp ) sdp = this.sdp.remote
    if( !sdp ) return

    const audio = sdp.getmedia( "audio" )
    if ( !audio ) return

    const secure = this.channels.secure.audio

    if( !secure.roleset ) {
      if( "active" === audio.setup ) {
        // remote is active → we are passive
        secure.dtlscontroller = false
      } else if( "passive" === audio.setup ) {
        // remote is passive → we are active
        secure.dtlscontroller = true
      } else if( "actpass" === audio.setup ) {
        // remote offers actpass; prefer passive so the remote (browser)
        // initiates DTLS after STUN - avoids sending ClientHello to
        // an unconfirmed address in projectrtp
        secure.dtlscontroller = false
      }
      secure.roleset = true
    }

    secure.offer = false
  }


  /**
   * Get the mode string for our media server perspective.
   * @param { object } media object returned by sdp.getmedia()
   * @returns { "active" | "passive" }
   */
  #getsrtpsetupforchannel( media ) {
    if( "active" == media.setup ) return "passive"
    if( "actpass" == media.setup ) return "passive"
    return "active"
  }

  /**
   * Returns and object we can pass into an openchannel function,
   * { remote: {} } - the remote can be passed into set remote on
   * an already open channel.
   * @returns { Promise< object | undefined > }
   */
  async #createchannelremotedef() {

    const iswebrtc = this._iswebrtc

    let target
    try{
      target = await this.#getremotetarget( iswebrtc )
    } catch( e ) {
      throw new Error( e )
    }


    if( !target ) return
    const address = target.address
    const port = target.port

    const codec = this.sdp.remote.selected
    if( !codec ) return

    const chandef = {
      "remote": { address, port, codec: codec.pt }
    }

    /* dynamic payload types */
    const dpts = this.sdp.remote.getdynamicpayloadtypes()
    if( "rfc2833" in dpts ) chandef.remote.rfc2833pt = dpts.rfc2833.payload
    if( "ilbc" in dpts ) chandef.remote.ilbcpt = dpts.ilbc.payload

    if( iswebrtc ) {

      const audio = this.sdp.remote.getmedia( "audio" )
      if( !audio ) return

      const hash = audio.fingerprint.hash
      if( hash ) {
        chandef.remote.dtls = {
          "fingerprint": { hash },
          "mode": this.#getsrtpsetupforchannel( audio )
        }
      }
    }
    return chandef
  }

  /**
   * The single video codec name ("vp8"/"h264") both relay legs have agreed on,
   * or undefined until one leg fixes it. See #pincommonvideocodec.
   * @type { string | undefined }
   * @private
   */
  #commonvideocodec = undefined

  /**
   * The remote def ({ address, port, codec, dtls }) our video relay leg was
   * last pointed at - what a replacement leg on another node is opened with
   * (#mixdifferentnode) so it relays the same codec to the same place.
   * @type { object | undefined }
   * @private
   */
  #videoremote = undefined

  /**
   * Is our video relay leg DTLS-SRTP? The leg says so itself once it has been
   * pointed somewhere (#videoremote carries a dtls block or it does not).
   * One we have offered and not yet had answered is what the call is: only a
   * WebRTC leg is ever given a dtls block (#videodtlsforchannel).
   * @returns { boolean }
   * @private
   */
  #videosecure() {
    if( this.#videoremote ) return !!this.#videoremote.dtls
    return this._iswebrtc
  }

  /**
   * Has the application said video may cross between a DTLS-SRTP leg and a
   * plain RTP one? options.videoplain on either call of the pair (or set
   * globally) is that say-so. It is never assumed.
   * @param { call } [ othercall ]
   * @returns { boolean }
   * @private
   */
  #videoplainallowed( othercall ) {
    if( true === this.options.videoplain ) return true
    return !!othercall && !!othercall.options && true === othercall.options.videoplain
  }

  /**
   * Is our video relay leg one kind and othercall's the other - DTLS-SRTP and
   * plain RTP - with nothing from the application to allow it?
   * @param { call } othercall
   * @returns { boolean }
   * @private
   */
  #videotransportdiffers( othercall ) {
    if( this.#videoplainallowed( othercall ) ) return false
    return this.#videosecure() !== othercall.#videosecure()
  }

  /**
   * Would a video relay leg of ours, secure or not as given, be paired with a
   * leg of the other kind?
   *
   * A relay leg with no dtls block is plain RTP, and projectrtp moves a plain
   * leg's send address to wherever the last datagram came from - any
   * datagram, an empty one included, from anybody who finds its port. Bridged
   * to a DTLS-SRTP leg, that hands the secure party's video, decrypted by the
   * relay, to whoever sends to that port, and lets them send video back the
   * other way. So the two kinds are not paired: the leg that would complete
   * such a pair is not opened, its video is answered with port 0 (or the leg
   * we offered is closed), and the call carries on with audio. Plain to plain
   * and secure to secure are carried as before.
   *
   * Only legs already pointed somewhere count. Whichever leg of a pair is
   * negotiated second meets the first here, so both orders are covered, and a
   * ring group's unanswered legs decide nothing for the one that answers.
   * @param { boolean } secure
   * @returns { boolean }
   * @private
   */
  #pairedvideotransportdiffers( secure ) {
    for( const leg of this.#videorelaylegs() ) {
      if( leg === this || leg.destroyed ) continue
      if( !leg.channels.video || !leg.#videoremote ) continue
      if( this.#videoplainallowed( leg ) ) continue
      if( !!leg.#videoremote.dtls !== secure ) return true
    }
    return false
  }

  /**
   * The set of relay legs that must share one video codec: this call and its
   * paired leg (parent when we are the callee, children when we are the
   * caller). A relay only ever bridges a call to its immediate relatives, so
   * this reaches every leg that will exchange video with us.
   * @returns { call[] }
   * @private
   */
  #videorelaylegs() {
    const legs = [ this ]
    if( this.parent ) legs.push( this.parent )
    for( const child of this.children ) legs.push( child )
    return legs
  }

  /**
   * Fix the common video codec across this call and its paired relay leg(s).
   * The FIRST leg to negotiate video wins the choice; later legs read it back
   * via #commonvideocodec and constrain their own offer/answer to match, so
   * the pair can never split across vp8/h264. Idempotent; never overrides an
   * already-fixed choice.
   * @param { string } name - "vp8" or "h264"
   * @private
   */
  #pincommonvideocodec( name ) {
    if( !name ) return
    for( const leg of this.#videorelaylegs() ) {
      if( !leg.#commonvideocodec ) leg.#commonvideocodec = name
    }
  }

  /**
   * Video codecs to OFFER a relayed callee, as a space-separated name string.
   * The relay cannot transcode, so both legs must end on one common codec; we
   * guarantee it by offering the callee only codecs the paired (already
   * negotiated) leg supports, in that leg's preference order — the callee's
   * answer then fixes the single common codec. If the pair has already fixed
   * one, offer exactly that. With no paired leg (a standalone video call), or
   * a paired leg we have no SDP from yet (late negotiation), we offer our
   * full relay set. A paired leg whose SDP carries no video we can relay
   * (an audio-only caller) gets undefined: offer no video at all, there is
   * nobody to relay it to.
   * @returns { string | undefined }
   * @private
   */
  #relayvideocodecoffer() {
    const peer = this.parent

    /* The paired leg is already up with no video relay leg (answered
       audio-only, or its leg idle-closed): there is nobody to relay our video
       to, and offering it would open an orphan relay leg on us. */
    if( peer && peer.established && !peer.channels.video ) return

    if( this.#commonvideocodec ) return this.#commonvideocodec
    if( !peer ) return relayvideocodecs

    /* The paired leg may already have fixed the codec before we exist - e.g.
       the parent was answered first (hold music) and only then calls us. It
       pinned only itself, its answer is already on the wire and cannot
       change, so offer exactly that codec; offering the peer's whole list
       would let the callee pick a different one and split the relay. */
    if( peer.#commonvideocodec ) return peer.#commonvideocodec

    if( peer.sdp && peer.sdp.remote ) return relayvideocodecsof( peer.sdp.remote )
    return relayvideocodecs
  }

  /**
   * The highest h264 level we may let this leg receive (a level_idc, or
   * sdpgen.h264level1b): the relay hands it the paired leg's stream
   * unchanged, so it must be a level the paired leg(s) declared they decode
   * (h264levelof their remote SDP), and never above our registry's 3.1
   * (0x1f) - the level every relayed leg is offered, so the most any leg
   * that has not answered yet can be assumed to take.
   *
   * It is read only when this leg's local SDP is built: its answer
   * (#mirroranswermedia) or an offer we send (#configurelocalsdp - the
   * initial INVITE, or a re-INVITE we originate through reinvite()). Nothing
   * re-negotiates when a peer's level becomes known later, and a re-INVITE
   * the leg sends us is answered with the local SDP already built. So a leg
   * answered or offered before its peer exists (silent answer) keeps 0x1f,
   * and a later peer declaring less does not lower it, until and unless we
   * re-INVITE that leg for some other reason.
   * @returns { number }
   * @private
   */
  #h264levelcap() {
    let cap = h264registrylevel
    for( const leg of this.#videorelaylegs() ) {
      if( leg === this || !leg.sdp || !leg.sdp.remote ) continue
      const vm = leg.sdp.remote.getrelayvideo() || leg.sdp.remote.getrelayvideo( undefined, true )
      const level = sdpgen.h264level( vm )
      if( level && level < cap ) cap = level
    }
    return cap
  }

  /**
   * This call's video limits: defaults <- the callmanager's (global)
   * options.videolimits <- this call's, merged field by field (a call that
   * sets only framerate keeps the global bitrate). A call's options start as
   * a copy of the global ones, so both may be the same object - merging it
   * twice changes nothing. What our relay leg enforces (relaylimits, see
   * #openchannel) and what our SDP advertises (sdp.setvideolimits) - one set
   * of numbers for both.
   * @returns { object }
   * @private
   */
  #videolimits() {
    return videolimitsof( callmanager.options.videolimits, this.options.videolimits )
  }

  /**
   * Build the relay channel def for the video m-line, or undefined when there
   * is no video to relay. A video channel is a projectrtp relay channel
   * ({ relay: true }): it forwards RTP opaquely, so the codec is whatever the
   * far end offered (we mirror its payload type) and we never decode. The
   * relay travels on its own transport (its own port/ice), so no BUNDLE.
   * @param { boolean } [ answer ] - the remote SDP answers our video offer
   *   (it can only carry what we offered), rather than being an offer to vet
   * @returns { Promise< object | undefined > }
   * @private
   */
  async #createvideochandef( answer = false ) {
    if( !this.sdp.remote ) return

    /* The relay forwards opaque payload and only re-stamps the payload-type
       NUMBER, so both legs MUST carry the same codec or each side decodes the
       other's bytes under its own codec's label and renders nothing. If the
       paired leg has already fixed a common codec, pick THAT here; otherwise
       take the first relay codec the far end offered and pin the pair to it.
       The same chooser as the answer (mirrormedia) so, among several h264
       payloads, the relay targets the profile the answer actually accepted. */
    const wanted = this.#commonvideocodec
    /* the one video m-line the relay carries - the same the answer accepts
       (mirrormedia): a second video m-line or a disabled one is not it */
    const vm = this.sdp.remote.getrelayvideo( wanted, answer )
    const chosen = vm? sdpgen.choosevideocodec( vm, wanted, answer ): undefined
    if( !chosen ) return

    const iswebrtc = this._iswebrtc

    /* Fail closed: a WebRTC leg's video is DTLS-SRTP or it is nothing. With
       no fingerprint on the video m-line we have nobody to authenticate, and
       a relay leg opened without a dtls block is plain RTP - it latches onto
       whatever address sends to it, so anyone who found its port could
       inject video towards the other party, and the leg's own video would
       cross the wire unencrypted while our SDP (secure()) still claimed a
       fingerprint. No leg is opened: an offer's video is then answered with
       port 0 (a=inactive), an answer's closes the leg we offered. */
    if( iswebrtc && !hasfingerprint( vm ) ) {
      console.error( "WebRTC video m-line without a DTLS fingerprint - rejecting video on this call" )
      return
    }

    /* and fail closed on the pairing too: a leg that passed the check above
       is DTLS-SRTP when the call is WebRTC and plain RTP when it is not, and
       the two are not bridged to each other (#pairedvideotransportdiffers) */
    if( this.#pairedvideotransportdiffers( iswebrtc ) ) {
      console.error( "video would be relayed between a DTLS-SRTP leg and a plain RTP one - rejecting video on this leg (options.videoplain allows it)" )
      return
    }

    this.#pincommonvideocodec( chosen.codec.toLowerCase() )

    let target
    try{
      target = await this.#getremotetarget( iswebrtc, "video", vm )
    } catch( e ) {
      return
    }
    if( !target ) return

    /* codecs labels the payload type for the relay: projectrtp only reads a
       frame's size (relaylimits.maxfs) from PTs labelled "vp8" or "h264", and
       never guesses at an unlabelled one - so without this the resolution
       limit would never be enforced */
    const chandef = {
      "relay": true,
      "remote": {
        "address": target.address,
        "port": target.port,
        "codec": chosen.payload,
        "codecs": { [ chosen.codec.toLowerCase() ]: chosen.payload }
      }
    }

    const dtls = this.#videodtlsforchannel( iswebrtc, vm )
    if( dtls ) chandef.remote.dtls = dtls
    this.#videoremote = chandef.remote
    return chandef
  }

  /**
   * The DTLS block for the video relay channel, or undefined for plain RTP -
   * which is only ever a leg that is not WebRTC: #createvideochandef opens no
   * leg for a WebRTC video m-line without a fingerprint.
   * @param { boolean } iswebrtc
   * @param { object } vm - the remote video m-line
   * @returns { object | undefined }
   * @private
   */
  #videodtlsforchannel( iswebrtc, vm ) {
    if( !iswebrtc ) return
    return {
      "fingerprint": { "hash": vm.fingerprint.hash },
      "mode": this.#getsrtpsetupforchannel( vm )
    }
  }

  /**
   * Open the video relay channel alongside audio when the negotiation calls
   * for it. Best-effort: if it fails the call proceeds audio-only (the answer
   * then rejects video with port 0), so a video problem never fails a call.
   * Must run before the answer SDP is built so #mirroranswermedia sees a port.
   * @param { boolean } offering - true when we are about to OFFER (no remote
   *   SDP yet), false when answering the far end's offer
   * @param { boolean } [ wanted ] - video is wanted for this answer although
   *   options.video does not ask for it: the leg we are paired with
   *   negotiated video (#answerparent). Asked per answer, kept nowhere.
   * @private
   */
  async #openvideochannelifneeded( offering, wanted = false ) {
    if( true !== this.options.video && !wanted ) return
    if( this.channels.video ) return

    let videodef
    if( offering ) {
      /* offer path: no remote video yet, so a bare relay channel (its remote
         is set when the answer arrives) - unless there is no video to offer,
         i.e. our paired leg is audio-only. */
      if( !this.#relayvideocodecoffer() ) return
      videodef = { "relay": true }
    } else {
      /* answer path: only when the far end offered video we can relay (a
         codec compatible with the pair's) - otherwise the answer rejects
         video with port 0 and a relay leg would have nothing to carry. */
      try{
        videodef = await this.#createvideochandef()
      } catch( e ) {
        videodef = undefined
      }
      if( !videodef ) return
    }

    const chan = await this.#openrelayleg( videodef )
    if( !chan ) return

    /* #openrelayleg checked for a hangup before it returned, but its answer
       reaches us a turn later and the hangup may have run in between: it
       found no video leg to close, so a leg kept now is never closed */
    if( this.destroyed ) {
      closequietly( chan, "video leg opened after hangup" )
      return
    }

    this.channels.video = chan
    this.#startvideomonitor()
  }

  /**
   * Open a relay leg for our video and check it is one. undefined when the
   * media node opened none, opened a leg that is not a relay, or the call was
   * hung up while we waited - the leg, if any, is closed.
   * @param { object } videodef
   * @param { call } [ owner ] - the call the leg is for, when it is not us:
   *   a leg we open on our node for another call (#rehomevideo)
   * @returns { Promise< object | undefined > }
   * @private
   */
  async #openrelayleg( videodef, owner = this ) {
    let chan
    try{
      chan = await this.#openchannel( videodef, owner === this? undefined: owner, "video" )
    } catch( e ) {
      console.trace( e )
    }
    if( !chan ) return

    /* The open is a round trip to the media node and the probe below can
       take a second. A call hung up in either wait has already closed the
       video leg it knew of - none - so a leg that arrives now belongs to
       nobody: on the node it would hold its port until the idle limit, an
       hour for a leg that was never pointed anywhere. Close it instead. */
    if( owner.destroyed ) {
      closequietly( chan, "video leg opened after hangup" )
      return
    }

    /* never carry video on a projectrtp without relay mode - the call goes
       audio-only instead (the answer rejects video with port 0) */
    const isrelay = await isrelaychannel( chan )
    if( owner.destroyed ) {
      closequietly( chan, "video leg opened after hangup" )
      return
    }
    if( !isrelay ) {
      console.error( "projectrtp opened no relay leg for video (no relay mode on this node?) - carrying the call audio-only" )
      closequietly( chan, "rejected video leg" )
      return
    }

    return chan
  }

  /**
  Sets our hangup cause correctly - if not already set.
  @param { string } src
  @param { object } [ reason ]
  @private
  */
  _sethangupcause( src, reason ) {
    if( !this.hangup_cause ) {
      if( reason ) {
        this.hangup_cause = reason
      } else {
        this.hangup_cause = hangupcodes.NORMAL_CLEARING
        if( "wire" === src && !this.state.established ) {
          this.hangup_cause = hangupcodes.ORIGINATOR_CANCEL
        }
      }
      /* make sure we don't copy src back into our table of causes */
      this.hangup_cause = Object.assign( { "src": src }, this.hangup_cause )
    }
  }

  /**
    Use this as our destructor. This may get called more than once depending on what is going on.
    Clean up all timers and tidy up any outstanding promises.
    @private
  */
  _cleanup() {
    if( this.state.cleaned ) return
    this.state.cleaned = true

    /* Clean up promises (ensure they are resolved) and clear any timers */
    for ( const [ key, value ] of Object.entries( this._timers ) ) {
      if( value ) clearTimeout( value )
      this._timers[ key ] = undefined
    }

    const authreject = this._promises.reject.auth
    this._promises.reject.auth = undefined
    this._promises.resolve.auth = undefined
    if( authreject ) authreject( new SipError( hangupcodes.REQUEST_TIMEOUT, "Auth timed out (cleanup)" ) )

    const chanev = this._promises.resolve.channelevent
    this._promises.resolve.channelevent = undefined
    this._promises.reject.channelevent = undefined
    this._promises.promise.channelevent = undefined
    if( chanev ) chanev()

    const resolves = []
    for ( const [ key, value ] of Object.entries( this._promises.resolve ) ) {
      if( value ) resolves.push( value )
      this._promises.resolve[ key ] = undefined
    }

    /* Call outstanding resolves for promises - this will trigger out hangup promise also */
    resolves.forEach( r => r( this ) )

    callstore.delete( this ).then( () => {
      this._em.emit( "call.destroyed", this )
      callmanager.options.em.emit( "call.destroyed", this )

      this._em.emit( "call.reporting", this )
      callmanager.options.em.emit( "call.reporting", this )

      return 0
    } ).catch( ( e ) => { console.error( e ) } )
  }

  /**
   * @param { boolean } value - allow our relation (child or parent) to hang us up or not - set to true if this leg wants to continue
   */
  set continueonotherhangup( value ) {
    this.options.continueonotherhangup = value
  }

  /**
   * @returns { boolean }
   */
  get continueonotherhangup() {
    return this.options.continueonotherhangup
  }

  /**
   * Used by our frame to a) continue a hangup which has been initiated by either us or the network.
   * Complete the hangup, including hanging up all children and waiting for them to complete their
   * hangup.
   * @param { "us" | "wire" } [ src ] - "us"|"wire"
   * @param { object } [ reason ] - one of the reasons from the hangupcodes enum - only used if we havn't alread set our reason
   * @private
  */
  // eslint-disable-next-line complexity
  async _onhangup( src = "us", reason ) {
    if( this._state._onhangup ) {
      await this.waitforhangup()
      return
    }
    this._state._onhangup = true

    this._sethangupcause( src, reason )
    await this.#handlewirehangup( src )

    /* flag destroyed so when we receive our close event we know what to do */
    this.destroyed = true
    this.#stopvideomonitor()

    /* Start closing the video relay leg, and do not wait for it: an
       unresponsive media node only rejects the close after its timeout, and
       waiting here held the audio channel, the SIP dialog and everyone on
       waitforhangup for that long before audio even started to close. The
       leg's close event records itself (#recordvideoclose), keyed on the leg,
       and a video leg is not in channels.count, so nothing below - and no
       cleanup left to audio's close event - needs it. */
    const video = this.channels.video
    if( video ) {
      this.channels.video = undefined
      /* asked to close before audio is, as it was, so its close is normally
         recorded first; close() may throw, or reject much later */
      let closing
      try {
        closing = Promise.resolve( video.close( { timeout: 60 * 1000 } ) )
      } catch( e ) {
        closing = Promise.reject( e )
      }
      closing.catch( ( e ) => console.error( "timed out waiting for video channel close", e ) )
    }

    if( this.channels.audio ) {
      try {
        const cl = await this.channels.audio.close( { timeout: 60 * 1000 } )
        /* This probably needs tidying for consistency. If projectrtp is loaded as a modyule then this will return tru or false
        If it is a remote node we will get the close object. If this happens then this has also been passed back to us as
        an event on the event listener so we can safely return here and not call _cleanup */
        if( "object" == typeof cl ) return
      } catch( e ) {
        console.error( "timed out waiting for channel close", e )
      }
    }

    try {
      this._cleanup()
    } catch( e ) {
      throw new Error( e )
    }
  }

  /**
   *
   * @param { "us"|"wire" } src
   * @returns
   */
  async #handlewirehangup( src ) {

    if( "wire" != src ) return

    /*
    1. Hangup our children regardless of our state
    2. If we are established and the only child child - hangup our parent (unless otherwise told not to: parent.continueonotherhangup)
      */
    const hangups = this.#hangupchildren()
    this.#hangupparent( hangups )

    /* wait for all relatives to complete their hangup */
    if( 0 < hangups.length ) {
      try{
        await Promise.all( hangups )
      } catch( e ) {
        throw new Error( e )
      }
    }
  }

  /**
   * If options allow hangup parent
   * @param { Array } hangups
   */
  #hangupparent( hangups ) {
    if( this.established && this.options.hangupparentonhangup && this.parent ) {
      if( !this.parent.options.continueonotherhangup && 2 > this.parent.children.size ) {
        hangups.push( this.parent.hangup( this.hangup_cause ) )
      }
    }
  }

  /**
   * If options allow - hangup other children
   * @returns { Array< Promise > }
   */
  #hangupchildren() {
    const hangups = []
    if( this.options.hangupchildrenonhangup ) {
      for( const child of this.children ) {
        if( !child.options.continueonotherhangup ) {
          hangups.push( child.hangup( this.hangup_cause ) )
        }
      }
    }
    return hangups
  }

  /**
   * Hangup the call with reason. Public interface for callers to use.
   * @param { object } reason - one of the reasons from the hangupcodes enum
   * @param { boolean } [ tone ] if true play the appropriate tone instead of actaully hanging up
   * @param { "wire" | "us" } [ source ] - who initiated the hangup - typically us - but if the signal came from another network interface - then wire
   *
   */
  async hangup( reason, tone = false, source = "us" ) {
    try {
      if( this._state._hangup || this._state._onhangup ) {
        await this.waitforhangup()
        return
      }

      this._sethangupcause( source, reason )
      this._state._hangup = true
      if( this.state.established ) {
        if( this.#hangupestablish( reason, tone ) ) return
      } else if( "uac" === this.type && this.state.trying ) {
        await this.#hangupnotestablish( reason )
        await this._onhangup( source, reason )
        return
      } else if( this._res ) {
        this._res.send( this.hangup_cause.sip )
        await this._onhangup( source, reason )
        return
      }

      await this.#destroydialog()
    } catch( e ) {
      console.trace( e )
    }

    await this._onhangup( source, reason )
  }

  /**
   *
   * @param { object } [ dialog ] - defaults to ours
   * @returns { Promise }
   */
  async #destroydialog( dialog = this._dialog ) {
    if( !dialog ) return
    if( !dialog.destroy ) return

    try {
      await dialog.destroy()
    } catch( e ) {
      /* silent */
    }
  }

  /**
   * We have played a tone - give it a limit.
   */
  #scheduledelayedhangup() {

    this._timers.delayedhangup = setTimeout( async () => {
      if( this._state._onhangup ) return
      try {
        await this.#destroydialog()
      } catch ( e ) {
        console.trace( e )
      }

      await this._onhangup()

    }, 5000 )
  }

  /**
   * @param { object } reason - plays the apropropriate tone
   * @param { boolean } tone
   */
  #hangupestablish( reason, tone ) {
    if( !reason ) return false
    if( !tone ) return false
    if( "object" != typeof reason ) return false

    /* _hangup goes back to false so that the phone's BYE (the dialog's
       destroy handler) or a hangup() during the tone ends the call at once:
       both wait on _hangup. _hanguptone says the call is ending to everything
       else (destroyedcancelledorhungup), so a REFER during the tone is
       refused rather than transferring a call that is going (SIP-336). */
    switch( reason.sip ) {
    case 486:
      this._state._hangup = false
      this._state._hanguptone = true
      this.play( this.engagedsoup )
      this.#scheduledelayedhangup()
      return true
    case 480:
      this._state._hangup = false
      this._state._hanguptone = true
      this.play( this.unobtainablesoup )
      this.#scheduledelayedhangup()
      return true
    }

    return false

  }

  /**
   * The call is not established so send a cancel.
   * @param { object } reason
   * @returns { Promise }
   */
  async #hangupnotestablish( reason ) {
    try {
      this.canceled = true
      if( this._req ) {
        if (
          reason === hangupcodes.PICKED_OFF ||
          reason === hangupcodes.LOSE_RACE
        ) {
          await this._req.cancel( { headers: {
            Reason: "SIP;cause=200;text=\"Call completed elsewhere\""
          } } )
          return
        } else if ( reason === hangupcodes.REQUEST_TIMEOUT && this.options.uactimeoutreason ) {
          await this._req.cancel( { headers: {
            Reason: this.options.uactimeoutreason
          } } )
          return
        }
        await this._req.cancel()
      }
    } catch( e ) { console.trace( e ) }
  }

  /**
   *
   * @returns { Promise }
   */
  async waitforhangup() {

    if( !this._promises.promise.hangup ) {
      return
    }

    await this._promises.promise.hangup
    this._promises.promise.hangup = undefined
    this._promises.resolve.hangup = undefined

  }

  /**
  * Send an UPDATE. Use to updated called id, caller id, sdp etc. Send in dialog - TODO look how to send
  * early as this is recomended in the RFC.
  * @param { object } [ remote ]
  */
  async update( remote ) {
    /* if we are asked to update it suggests we have received new information and overrides should go */
    delete this.options.callerid
    delete this.options.calledid

    if( remote ) {
      if( remote.callerid ) {
        if ( remote.callerid.number )
          this.callerid = remote.callerid.number
        else
          this.callerid = remote.callerid.user

        this.calleridname = remote.callerid.name
      }
    }

    this._em.emit( "call.updated", this )
    callmanager.options.em.emit( "call.updated", this )

    if( !this._dialog ) {
      console.trace( "Early update not currently supported" )
      return false
    }

    /* Check client supports update */
    if( !this._allow ) return false
    if( !/\bupdate\b/i.test( this._allow ) ) return false

    const requestoptions = {}
    requestoptions.method = "UPDATE"
    if( this.sdp.local ) {
      requestoptions.body = this.sdp.local.toString()
    }

    this.#configcalleridfornewuac()


    this._dialog.request( { ...this.options, ...requestoptions } )
      .catch( () => {
        if( this.destroyed ) return
        this.hangup( hangupcodes.USER_GONE )
      } )

    return true
  }



  /**
   * @summary Creates a new SIP dialog. Returns a promise which resolves
   * when the dialog is either answered (or cancelled for some reason).
   * The promise resolves to a new call is one is generated, or undefined if not.
   * @param { calloptions } [ options ] - Options object. See default_options in index.js for more details.
   * @param { newuaccallbacks } [ callbacks ]
   * @return { Promise< call | false > } - returns a promise which resolves to a new call object if a dialog has been confirmed. If none are confirmed ten return false. Each attempt is fed into callbacks.early.
   */
  async newuac( options, callbacks = {} ) {

    if( !( "headers" in options ) ) options.headers = {}
    /* If max-forwards is not specified then we decrement the parent and pass on */

    const ouroptionsmaxforwards = getheadervalue( options.headers, "max-forwards" )
    const ourimportsmaxforwards = getheadervalue( this.propagate.headers, "max-forwards" )

    if( !ouroptionsmaxforwards && !ourimportsmaxforwards ) {
      let maxforwards = 70
      if( this._req.has( "Max-Forwards" ) ) {
        maxforwards = parseInt( this._req.get( "Max-Forwards" ) ) - 1
        if( isNaN( maxforwards ) || 0 >= maxforwards ) return false
      }
      options.headers[ "max-forwards" ] = maxforwards
    }

    if( !options.orphan && !options.parent ) {
      options.parent = this
    }

    return await call.newuac( options, callbacks )
  }

  static async #checkmaxcallsforentity( options ) {
    /* We check call count early - so we can call multiple registrations */
    if( options.entity && options.entity.max ) {
      if( !options.entity.uri ) {
        options.entity.uri = options.entity.username + "@" + options.entity.realm
      }

      const cs = await callstore.getbyentity( options.entity.uri )
      if( cs && cs.size >= options.entity.max ) {
        return false
      }
    }
    return true
  }

  static async #sanityforcallcontact( options ) {

    if( !( await call.#checkmaxcallsforentity( options ) ) ) return false

    /* If we have an entity - we need to look them up */
    if( !callmanager.options.registrar ) return false
    if( !options.entity ) return false

    const contactinfo = await callmanager.options.registrar.contacts( options.entity )
    if( 0 == contactinfo.contacts.length )
      return false

    if( options.first )
      contactinfo.contacts = [ contactinfo.contacts[ 0 ] ]

    return contactinfo
  }

  /**
   *
   * @returns { Promise< boolean | object > }
   */
  static async #callcontactfornewuac( options, callbacks ) {

    const contactinfo = await call.#sanityforcallcontact( options )
    if( !contactinfo ) {
      if( callbacks.fail ) callbacks.fail()
      return false
    }

    let numcontacts = 0
    const ourcallbacks = {}
    let failcount = 0

    let waitonchildrenresolve
    const waitonchildrenpromise = new Promise( ( resolve ) => {
      waitonchildrenresolve = resolve
    } )

    ourcallbacks.early = ( c ) => {
      if( callbacks.early ) callbacks.early( c )
    }

    ourcallbacks.fail = ( c ) => {
      failcount++
      if( failcount >= numcontacts ) {
        /* we have no more to try */
        if( false !== waitonchildrenresolve ) {
          waitonchildrenresolve( false )
          waitonchildrenresolve = false
        }
      }
      if( callbacks.fail ) callbacks.fail( c )
    }

    ourcallbacks.prebridge = ( c ) => {
      if( callbacks.prebridge ) return callbacks.prebridge( c )
    }

    ourcallbacks.confirm = ( /** @type { call } */ c, /** @type { any } */ cookie ) => {
      if( false !== waitonchildrenresolve ) {
        waitonchildrenresolve( c )
        waitonchildrenresolve = false
        if( callbacks.confirm ) callbacks.confirm( c, cookie )
      }
    }

    for( const contact of contactinfo.contacts ) {
      if( undefined === contact ) continue
      const newoptions = { ...options }
      if ( newoptions.clicktocall )
        newoptions.partycalling = true

      if( contact.contact && "string" == typeof contact.contact ) {
        numcontacts++
        newoptions.contact = contact.contact
        // @ts-ignore
        call.newuac( newoptions, ourcallbacks )
      }
    }

    if( 0 == numcontacts ) {
      if( callbacks.fail ) callbacks.fail()
      return false
    }

    const child = await waitonchildrenpromise
    return child
  }

  /**
   * If any of our one of our related calls has a channel open
   * try and use it. NB (other favours the answered if not then the first)
   * It will use the channel on that call.
   * @param { object } [ channeldef ]
   */
  async #openrelatedchannel( channeldef ) {

    try {
      if( this.channels.audio ) return

      const othercall = this.other
      /* TODO: this is a hack. projectrtp has become too complicated with both a listen and connect
      mechanism. This is causing problems in code like this. There is no interface to
      detect which mode the channel is in - but the channels property will exist on a connect
      style channel. projectrtp will getrelatives a rewrite to support only one. */
      if( othercall && othercall.channels.audio ) {
        this.channels.audio = await othercall.#openchannel( channeldef, this )
        return
      }

      for( const other of this.relatives ) {
        if( other.channels && other.channels.audio ) {
          this.channels.audio = await other.#openchannel( channeldef, this )
          return
        }
      }

      this.channels.audio = await this.#openchannel( channeldef )
    } catch( e ) {
      console.trace( e )
    }
  }

  /**
   * RFC 3264: an answer's m-line list must mirror the offer's - same count,
   * same order. Without this a video offer received a single-audio-m-line
   * answer, which Chrome and Firefox reject outright. Video is accepted
   * only when a video relay leg exists to supply a port (channels.video,
   * opened by #openvideochannelifneeded before this runs, for a call whose
   * options.video asks for video or whose paired leg negotiated it);
   * otherwise a video offer is cleanly rejected with port 0 and the
   * call proceeds audio-only instead of failing.
   */
  #mirroranswermedia( offer = this.sdp.remote ) {
    if( !offer || !this.sdp.local ) return

    // @ts-ignore
    const videochannel = this.channels.video
    const videoport = ( videochannel && videochannel.local )?
      videochannel.local.port: 0

    /* Pin the accepted video codec to the one the paired relay leg fixed, so
       the answer never accepts a codec the other side isn't sending (which
       would forward one codec's bytes under another's payload type). */
    this.sdp.local
      .mirrormedia( offer, { videoport, "videocodec": this.#commonvideocodec } )
      .caph264level( this.#h264levelcap() )
      .setvideolimits( this.#videolimits() )
  }

  /**
   * If we have remote sdp we have to check they support 2833 before we add backand our options permit it.
   * If we have no remote sdp then we only check our options.
   */
  #checkandadd2833() {
    if( this.sdp.remote ) {
      if( this.options.rfc2833 && this.sdp.remote.has( "2833" ) ) {
        this.sdp.local.addcodecs( "2833" )
      }
    } else if( this.options.rfc2833 ) {
      this.sdp.local.addcodecs( "2833" )
    }
  }

  /**
   * @param { object } [ channeldef ]
   */
  async #openchannelsfornewuac( channeldef ) {
    if( this.options.late ) {
      this.#noack = true /* this is a MUST for late negotiation */
    } else {

      await this.#openrelatedchannel( channeldef )
      if( !this.channels.audio ) {
        this.#servererror( "Failed to open channel" )
        return
      }

      await this.#openvideochannelifneeded( true )
      /* hung up while the video leg opened: newuac sends no INVITE */
      if( this.destroyedcancelledorhungup ) return

      this.#configurelocalsdp()
    }
  }

  /**
   * We have an open channel so now configure our local SDP
   * object to match.
   */
  #configurelocalsdp() {

    if( !this.channels.audio ) return
    if( !this.channels.audio.local ) return

    const oldsdp = this.sdp.local

    this.sdp.local = sdpgen.create()
      .addcodecs( this.options.preferedcodecs )
      .setaudioport( this.channels.audio.local.port )
      .setconnectionaddress( this.channels.audio.local.address )

    this.#checkandadd2833()

    /* maintain selection */
    if( oldsdp && oldsdp.selected ) this.sdp.local.select( oldsdp.selected )

    /* Offer video (VIDEO-WAITING-ROOM): open a relay leg and add a video
       m-line offering h264/vp8 on its own transport. The guest's answer
       points the relay at their video address (#adoptanswervideo), and a
       guest declining video (port 0) has the unused leg closed there. */
    if( this.channels.video && this.channels.video.local ) {
      const videocodecs = this.#relayvideocodecoffer()
      if( videocodecs ) {
        this.sdp.local
          .addcodecs( videocodecs )
          .setvideoport( this.channels.video.local.port )
          .caph264level( this.#h264levelcap() )
          .setvideolimits( this.#videolimits() )
      }
    }

    /* a re-offer (reinvite) keeps every m-line the dialog has had, in order,
       with the ones we no longer carry (a video leg that idle-closed, an
       m-line we rejected) disabled with port 0 - RFC 3264 8.1 */
    this.sdp.local.preservemlines( oldsdp )

    /* DTLS is only supported ( outbound ) on websocket connections */
    if( this._iswebrtc ) {
      this.channels.secure.audio.offer = true
      const permedia = this.#videopermedia()
      this.sdp.local
        .addssrc( this.channels.audio.local.ssrc, permedia.ssrc )
        .secure( this.channels.audio.local.dtls.fingerprint, this.#getsrtpsetup( this.channels.secure.audio ) )
        .addicecandidates( this.channels.audio.local.address, this.channels.audio.local.port, this.channels.audio.local.icepwd, permedia.ice )
        .rtcpmux()
        .icelite()
    }
  }

  /**
   *
   * @param { object } callbacks
   * @returns
   */
  // eslint-disable-next-line complexity
  async #onnewuacsuccess( callbacks ) {

    if( this.destroyedcancelledorhungup ) {
      return this
    }

    this.callbacks = callbacks

    if( this.parent ) {
      const hangups = []
      for( const child of this.parent.children ) {
        if( child !== this ) {
          child.detach()
          hangups.push( child.hangup( hangupcodes.LOSE_RACE ) )
        }
      }
      /* do not block the winner - race losers complete in background */
      Promise.all( hangups ).catch( ( e ) => console.error( e ) )
    }
    callstore.set( this )

    if ( this._dialog.sip )
      this.sip.tags.remote = this._dialog.sip.remoteTag

    let cookie = undefined
    try {
      if( callbacks.prebridge )
        cookie = await callbacks.prebridge( this )
    } catch( e ) {
      console.trace( e )
    }

    try {
      if( true === this.#noack ) {
        await this._onlatebridge()
      } else {
        await this._onearlybridge()
      }
    } catch ( e ) {
      console.trace( e )
    }

    /* gone before it answered our parent - the far end's BYE while it was
       being bridged, which may still be waiting on our parent's hangup, or
       ours: it was never answered, so no confirm, and newuac reports it
       failed (SIP-335). One that has answered our parent was answered,
       whatever has happened to it since: it is confirmed, and reported
       answered. */
    if( this.destroyedcancelledorhungup && !this.#answeredparent ) return this

    try {
      if( callbacks.confirm ) await callbacks.confirm( this, cookie )
    } catch( e ) {
      console.trace( e )
    }

    this._em.emit( "call.answered", this )
    callmanager.options.em.emit( "call.answered", this )

    return this
  }

  /**
   *
   * @param { object } err
   */
  #onnewuaccatch( err ) {
    if( !this._state._hangup ) {
      if ( undefined !== err.status ) {
        let reason = hangupcodes.REQUEST_TERMINATED
        if( err.status in inboundsiperros ) reason = inboundsiperros[ err.status ]

        this.state.destroyed = true
        this._onhangup( "wire", reason )
      } else {
        console.trace( err )
      }
    }
  }

  /**
   * https://www.ietf.org/proceedings/50/I-D/sip-privacy-01.txt
   * @returns { object }
   */
  #configcalleridfornewuac() {
    let callerid, calleridrem
    let party = ";party=calling"

    if( "inbound" === this.direction ) {
      callerid = this.calledid
      calleridrem = this.calledid
    } else {
      callerid = this.callerid
      calleridrem = this.callerid
      party = ";party=called"
    }

    // pull out values and sanitise
    const callername = sanitizecalleridname( callerid.name ? callerid.name : callerid.user )

    const callernumber = sanitizecalleridnumber( callerid.user )
    const callerhost = callerid.host

    const callernamerem = sanitizecalleridname( calleridrem.name ? calleridrem.name : calleridrem.user )
    const callernumberrem = sanitizecalleridnumber( calleridrem.user )
    const callerhostrem = calleridrem.host

    // build header strings
    const calleridstr = `"${callername}" <sip:${callernumber}@${callerhost}>`
    const calleridstrrem = `"${callernamerem}" <sip:${callernumberrem}@${callerhostrem}>`

    // handle privacy
    let privacy = ""
    if( true === this.options.privacy ) {
      privacy = ";privacy=full"
    }

    /*
      RFC 3325 - should we also consider the P-Preferred-Identity header?
      P-Asserted-Identity?
    */
    this.options.headers[ "remote-party-id" ] = calleridstrrem + party + ";screen=yes" + privacy
    this.options.headers[ "from" ] = calleridstr

    return { user: callernumber, realm: callerhost }
  }


  /**
   * Order of priority:
   * 1. existing to field
   * 2. called id number and entity realm
   * 3. entity full uri
   * @returns
   */
  #configureto() {
    if( this.options.headers[ "to" ] ) return
    if( !this.options.entity ) return

    if( this.options?.calledid?.number ) {
      this.options.headers[ "to" ] = "<sip:" + this.options.calledid.number + "@" + this.options.entity.realm + ">"
      return
    }

    this.options.headers[ "to" ] = "<sip:" + this.options.entity.uri + ">"
  }

  /**
   *
   * @param { string } contactstr
   */
  #configautoanswerfornewuac( contactstr ) {

    const parts = parseuri( contactstr )

    if( this.options.clicktocall ) {
      this.options.partycalling = true
      this.options.autoanswer = true
    }

    if( !this.options.contactparams ) this.options.contactparams = ""
    if( true === this.options.autoanswer ) {
      this.options.headers[ "call-info" ] = `<sip:${parts.host}>;answer-after=0`
      this.options.headers[ "alert-info" ] = "auto-answer"
      this.options.contactparams += ";intercom=true"
    } else if ( "number" == typeof this.options.autoanswer ) {
      this.options.headers[ "call-info" ] = `<sip:${parts.host}>;answer-after=${this.options.autoanswer}`
      this.options.headers[ "alert-info" ] = "auto-answer"
      this.options.contactparams += ";intercom=true"
    }
  }

  /**
   * Export headers from optioms
   * @param { object } options
   */
  export( options ) {
    if ( options.headers ) {
      for ( const header in options.headers ) {
        this.propagate.headers[ header ] = options.headers[ header ]
      }
    }
    if ( options.autoanswer ) this.propagate.autoanswer = options.autoanswer
  }

  /**
   * Import headers from parent call
   */
  import() {
    if ( this.parent ) {
      for ( const header in this.parent.propagate.headers ) {
        if ( !( header in this.options.headers ) ) {
          this.options.headers[ header ] = this.parent.propagate.headers[ header ]
        }
      }
      if( "autoanswer" in this.parent.propagate ) {
        this.options.autoanswer = this.parent.propagate.autoanswer
      }
    }
  }

  #confignetwork( options, ) {
    const addressparts = parseuri( options.contact )
    if( addressparts ) {
      this.network.remote.address = addressparts.host
      if( addressparts.port ) this.network.remote.port = addressparts.port
    }
  }

  /**
   * @typedef { object } calloptions
   * @property { call } [ parent ] - the parent call object
   * @property { boolean } [ orphan ] - orphan this call once made
   * @property { string } [ contact ] - The contact string
   * @property { string } [ proxy ] - send the request through an outbound proxy, specified as full sip uri or address[:port]
   * @property { string } [ preferedcodecs ] as it says
   * @property { boolean } [ rfc2833 ] if set to true enable 2833
   * @property { string } [ contactparams ] - additional params to add to the contact string in the invite
   * @property { object } [ auth ]
   * @property { string } [ auth.username ] - If SIP auth required username
   * @property { string } [ auth.password ] - If SIP auth required password
   * @property { object } [ headers ] - Object containing extra sip headers required.
   * @property { number } [ uactimeout ] - override the deault timeout
   * @property { string } [ uactimeoutreason ] - send a reason for timeout as Reason header
   * @property { true | number } [ autoanswer ] - if true add call-info to auto answer, if number delay to add
   * @property { boolean } [ clicktocall ] - if set to true, will set autoanswer to true and set to partycalling
   * @property { boolean } [ partycalled ] - we are the one recevieving the call
   * @property { boolean } [ partycaller ] - retired - wrong term use partycalling
   * @property { boolean } [ partycalling ] - we are the party making the call
   * @property { boolean } [ late ] - late negotiation
   * @property { object } [ videolimits ] - what a video relay leg lets its far end
   *   send, enforced by projectrtp and advertised in our SDP: { bitrate, burst,
   *   packetrate, framerate, maxfs } - see videolimitdefaults. Per call it is
   *   merged field by field over the global one
   * @property { boolean } [ videoplain ] - allow video to be relayed between a DTLS-SRTP
   * (WebRTC) leg and a plain RTP one. Off unless true: a plain relay leg sends its video to
   * whoever last sent to its port, so the pairing is refused and the call is audio-only
   * @property { boolean } [ privacy ] - sets the privacy
   * @property { entity } [ entity ] - used to store this call against and look up a contact string if not supplied.
   * @property { object } [ entity ]
   * @property { string } [ entity.username ]
   * @property { string } [ entity.realm ]
   * @property { string } [ entity.uri ]
   * @property { number } [ entity.max ] - if included no more than this number of calls for this entity (only if we look user up)
   * @property { number } [ entity.first ] - if multiple contacts for this entity use the first only
   * @property { object } [ callerid ]
   * @property { string } [ callerid.number ]
   * @property { string } [ callerid.name ]
   * @property { string } [ callerid.host ]
   * @property { object } [ calledid ]
   * @property { string } [ calledid.number ]
   * @property { string } [ calledid.name ]
   * @property { boolean } [ continueonotherhangup ] - if true continue on other hangup
   * @property { boolean } [ hangupchildrenonhangup ]
   * @property { boolean } [ hangupparentonhangup ]
   * @property { call  } [ bond ] - other channel to bond to for pottential channel pairing
   */

  /**
  * @callback earlycallback
  * @param { call } call - our call object which is early
  */

  /**
   * @callback confirmcallback
   * @async
   * @param { call } call - our call object which is early
   */

  /**
   * @callback failcallback
   * @param { call } call - our call object which is early
   */

  /**
   * @callback onconnectcallback
   * @async
   * @param { call } call - the (outbound) call which has just connected and been bridged with its parent
   */

  /**
   * @callback connecthookcallback
   * @async
   * @param { call } call - the connecting (callee/agent) leg being bridged with the caller leg the hook was registered on
   */

  /**
   * @typedef { object } newuaccallbacks
   * @property { earlycallback } [ early ] - callback to provide a call object with early call (pre dialog)
   * @property { confirmcallback } [ confirm ] - called when a dialog is confirmed but before it is bridged with a parent - this provides an opportunity for another call to adopt this call
   * @property { failcallback } [ fail ] - Called when child is terminated
   * @property { onconnectcallback } [ onconnect ] - called after this call has connected and been bridged/mixed with its parent
   */

  /**
   * @summary Creates a new SIP dialog(s). Returns a promise which resolves
   * when the dialog is either answered (or cancelled for some reason).
   * The promise resolves to a new call is one is generated, or undefined if not.
   * @param { calloptions } [ options ] - Options object. See default_options in index.js for more details.
   * @param { newuaccallbacks } [ callbacks ]
   * @return { Promise< call | false > } - returns a promise which resolves to a new call object if a dialog has been confirmed. If none are confirmed then return false. Each attempt is fed into callbacks.early.
   */
  // eslint-disable-next-line complexity
  static async newuac( options, callbacks = {} ) {

    if( !options.contact && !options.entity ) return false

    /* If we don't have a contact we need to look up the entity */
    if( !options.contact || "string" !== typeof options.contact ) {
      return await call.#callcontactfornewuac( options, callbacks )
    }

    const newcall = new call()
    newcall.type = "uac"

    if( options.parent ) {
      options.parent.counters.newuac += 1
      options.parent.adopt( newcall )
    }

    newcall.bond( options.bond )

    // spread is not recursive
    newcall.options = { ...newcall.options, ...options }
    const tmpheaders =  { ...callmanager.options.headers, ...newcall.options.headers, ...options.headers }
    newcall.options.headers = keynameslower( tmpheaders )

    if( options.entity ) {
      newcall.entity = options.entity
      callstore.set( newcall )
    }

    newcall.#configcalleridfornewuac()
    newcall.#configureto()
    newcall.import()

    newcall.#configautoanswerfornewuac( options.contact )

    newcall.options.headers[ "allow-events" ] = "talk, hold, presence, as-feature-event, dialog, call-info, sla, include-session-description, message-summary, refer"
    newcall.options.headers[ "allow" ] = "INVITE, ACK, BYE, CANCEL, OPTIONS, MESSAGE, INFO, UPDATE, REGISTER, REFER, NOTIFY, PUBLISH, SUBSCRIBE"
    newcall.options.headers[ "supported" ] = "timer, path, replaces"
    newcall.options.headers[ "min-se" ] = "90"
    newcall.options.headers[ "session-expires" ] = `${callmanager.options.seexpire/1000}`

    newcall.#confignetwork( options )

    let newdialog, earlypromise
    let settlewatchdog
    try {
      await newcall.#openchannelsfornewuac()

      /* Opening the channels waits on the media node - twice over, and on a
         probe of up to a second, when we offer video. A call hung up in that
         wait (the caller cancelled, so its children were hung up) has
         nothing to offer and nobody to offer it for, and no CANCEL could
         follow an INVITE sent now: the far end would ring for a caller who
         has gone. Nothing is sent. */
      if( newcall.destroyedcancelledorhungup ) {
        callstore.delete( newcall )
        if( callbacks.fail ) callbacks.fail( newcall )
        return newcall
      }

      const settlems = newcall.options.uactimeout || callmanager.options.uactimeout
      const createuacpromise = callmanager.options.srf.createUAC(
        options.contact + newcall.options.contactparams,
        {
          ...newcall.options,
          ...{ noAck: newcall.#noack },
          ...{ localSdp: newcall.sdp.local?newcall.sdp.local.toString():""
          } }, {

          cbRequest: ( err, req ) => {

            if( !req ) {
              newcall.state.destroyed = true
              newcall.hangup( hangupcodes.SERVER_ERROR )
              console.trace( "No req object??", err )
              return
            }

            /* set new uac timeout */
            newcall.uactimeout = newcall.options.uactimeout

            /* extend our parent ring timeout if necasary */
            if( options.parent ) {
              options.parent.uactimeout = Math.max( callmanager.options.uactimeout, newcall.options.uactimeout )
            }

            newcall._req = req
            newcall.state.trying = true

            newcall.sip = {
              "callid": req.getParsedHeader( "call-id" ),
              "tags": {
                "local": req.getParsedHeader( "from" ).params.tag,
                "remote": ""
              },
              "contact": [ { "uri": options.contact } ]
            }

            callstore.set( newcall )
            if( callbacks && callbacks.early ) callbacks.early( newcall )
            callmanager.options.em.emit( "call.new", newcall )
          },
          cbProvisional: async ( res ) => {
            newcall._res = res

            newcall.parseallow( res )

            if( 180 === res.status ) {
              newcall._onring()
            } else if( 183 === res.status ) {
              earlypromise = newcall._onearly()
              /* Early media: the far end is progressing (e.g. a carrier sending
                 183 Session Progress that answers only after the ring timeout
                 would fire). _onearly clears the ring timer (_timers.newuac);
                 also clear the settle watchdog so it doesn't tear the call down
                 with a REQUEST_TIMEOUT before the (late) answer arrives. The SIP
                 transaction layer remains the backstop if it never answers. */
              if( settlewatchdog ) {
                clearTimeout( settlewatchdog )
                settlewatchdog = undefined
              }
            }

            if( newcall.canceled ) {
              newcall.hangup()
            }
          }
        } )

      const settlewatchdogpromise = new Promise( ( resolve, reject ) => {
        settlewatchdog = setTimeout( async () => {
          try {
            await newcall.hangup( hangupcodes.REQUEST_TIMEOUT )
          } catch ( e ) { /* silent */ }

          reject( Object.assign( new Error( "newuac settle timeout" ), { status: 408 } ) )
        }, settlems )
      } )

      newdialog = await Promise.race( [ createuacpromise, settlewatchdogpromise ] )
    } catch ( err ) {
      newcall.#onnewuaccatch( err )
      try{
        if ( 301 == err.status || 302 == err.status && options.parent ) {
          const calltorefer = options.parent

          const mf = parseInt( newcall.options.headers[ "max-forwards" ] )
          /* a phone should never forward if we indicate this - but to be sure */
          if( 0 !== mf ) {
            calltorefer.state.refered = true
            // @ts-ignore
            calltorefer.referingtouri = parseuri( err.res.getParsedHeader( "contact" )[ 0 ].uri )
            // @ts-ignore
            calltorefer.referedby = newcall

            newcall.detach()

            calltorefer._em.emit( "call.referred", calltorefer )
            callmanager.options.em.emit( "call.referred", calltorefer )
          }
        }
      } catch( e ) { console.error( e ) }
    } finally {
      if( settlewatchdog ) clearTimeout( settlewatchdog )
    }

    if( earlypromise ) await earlypromise

    if( !newdialog ) {
      callstore.delete( newcall )
      if( callbacks.fail ) callbacks.fail( newcall )
      return newcall
    }

    newcall.#parsesessionexpires( newdialog.res )
    newcall.parseallow( newdialog.res )

    newcall.#setdialog( newdialog )
    await newcall.#onnewuacsuccess( callbacks )

    if( newcall.destroyedcancelledorhungup ) {
      callstore.delete( newcall )
      if( callbacks.fail ) callbacks.fail( newcall )
    }

    return newcall
  }

  /**
   * assign our dialog and related items
   * @param { object } d
   */
  #setdialog( d ) {
    clearTimeout( this._timers.newuac )
    delete this._timers.newuac

    if( this.destroyedcancelledorhungup ) return

    this._dialog = d

    /* not established until we ack */
    this.state.establishing = true
    if( this.#noack ) return

    this.established = true
  }

  /**
   *
   * @param { object } req
   */
  #parsesessionexpires( req ) {
    if( !req ) return
    const se = req.get( "Session-Expires" )
    if( !se ) return

    const results = se.match( sessionexpirevaluere )
    let expiresin = parseInt( results[ 1 ] )

    /* min and max values */
    if( 90 > expiresin ) expiresin = 90
    if( 3600 < expiresin ) expiresin = 3600
    this.#seexpire = expiresin * 1000 /* mS */

    if( results[ 2 ] ) this.#refresher = results[ 2 ]
  }

  /**
   * Take as input a request or a response.
   * @param { object } req
   * @private - apart from test
   */
  parseallow( req ) {
    if( !req || !req.get ) return

    let allw = req.get( "Allow" )
    if( "string" === typeof allw ) {
      allw = allw.trim()
      allw = allw.replace( /"/g, "" )
      this._allow = allw.split( /[\s,]+/ )
    } else {
      const contact = req.getParsedHeader( "Contact" )
      if( !contact ) return
      if( contact[ 0 ].params && contact[ 0 ].params.methods ) {
        let methods = contact[ 0 ].params && contact[ 0 ].params.methods
        methods = methods.replace( /"/g, "" )
        this._allow = methods.split( /[\s,]+/ )
      }
    }
  }

  /**
   * If we are not called - we will assume we support timers - if we are called
   * then we check to see if it is supported to included required in our responce.
   * @param { object } req
   * @returns
   */
  #parsetimer( req ) {
    if( !req || !req.get ) return

    this.#timer = false

    let supported = req.get( "Supported" )
    if( "string" !== typeof supported ) return

    supported = supported.toLocaleLowerCase()
    if( -1 === supported.indexOf( "timer" ) ) return

    this.#timer = true
  }

  /**
  Create a new object when we receive an INVITE request.

  @param { object } req - req object from drachtio
  @param { object } res - res object from drachtio
  @returns { Promise< call > }
  */
  static async frominvite( req, res ) {
    const c = new call()

    c.type = "uas"
    c.#refresher = "uas"

    /**
      @typedef { Object } source
      @property { string } address
      @property { number } port
      @property { string } protocol
    */

    c.network.remote.address = req.source_address
    c.network.remote.port = req.source_port
    c.network.remote.protocol = req.protocol

    c.sip.callid = req.getParsedHeader( "call-id" )
    c.sip.contact = req.getParsedHeader( "contact" )
    c.sip.tags.remote = req.getParsedHeader( "from" ).params.tag

    /**
    @member
    @private
    */
    c._req = req
    c._req.on( "cancel", ( /*req*/ ) => c._oncanceled( /*req*/ ) )

    /**
    @member
    @private
    */
    c._res = res

    c.#parsesessionexpires( req )
    c.parseallow( req )
    c.#parsetimer( req )

    await callstore.set( c )
    callmanager.options.em.emit( "call.new", c )

    if( c._req.msg && c._req.msg.body ) {
      c.sdp.remote = sdpgen.create( c._req.msg.body )
      c.sdp.remote.intersection( callmanager.options.preferedcodecs, true )
      c.#parsesrtpsetup()
    }

    /* set a timer using the default */
    c.uactimeout = callmanager.options.uactimeout

    return c

  }

  static hangupcodes = hangupcodes
  static setcallmanager( cm ) {
    callmanager = cm
  }

  /**
   * @param { number } ms - timeout for new call
   */
  set uactimeout( ms ) {
    if( this.established ) return

    ms = Math.min( ms, 30 * 60 * 1000 )

    clearTimeout( this._timers.newuac )
    this._timers.newuac = setTimeout( () => {
      this.hangup( hangupcodes.REQUEST_TIMEOUT )
    }, ms )
  }
}

module.exports = call
