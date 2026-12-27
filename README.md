# node-red-teknoir-push-notifications

A Node-RED node that sends a browser notification to people in your Teknoir teamspace.

Add the node, set a title and deploy. By default it sends the text in `msg.payload` to everyone in the teamspace. The node runs in a Devstudio in a Teknoir teamspace and needs no login.

## Install

```
npm install --no-audit --no-update-notifier --no-fund --save --save-prefix=~ --production --engine-strict node-red-teknoir-push-notifications@teknoir/node-red-teknoir-push-notifications#0.1.0
```

Needs Node-RED 4.0 or newer and Node 18 or newer.

## Fields

| Field | What it does |
|---|---|
| Name | Optional. Shown under the node. |
| Title | Required, up to 80 characters. A text, a message property or a JSONata expression. |
| Message | Up to 200 characters. Default: `msg.payload`. Text, numbers and booleans work. Objects, arrays and buffers are an error. Empty means no message. |
| To | Email addresses separated by commas, at most 20. Empty means everyone in the teamspace. |
| Link | A page on the Teknoir site that opens when the notification is clicked, for example `/robots`. Must start with a single `/`. Empty opens the home page. |
| Interval | Seconds, 0 to 86400. After a notification is sent, messages in the next N seconds are dropped without an error. A failed send does not start the interval. 0 turns it off. Default 60. |
| Replace the previous one | A new notification from this node replaces its earlier one. |

Long titles and messages are shortened by Teknoir, not by the node.

## Message properties

In:

- `msg.payload`: the message text, unless you choose another property.
- `msg.to`: addresses as a string with commas or as an array. Used when the To field is empty. A list that is set but empty is an error, so it never turns into a notification to everyone.
- `msg.link`: a path such as `/robots`. Used when the Link field is empty.

Out:

- `msg.notification.recipients`: how many people got it. 0 means nobody has notifications turned on.
- `msg.notification.truncated`: true when Teknoir shortened the text.

Errors go to a catch node. The node status shows what happened ("sent to 3 people", "held back until 14:02:10", "too many, try again in 1 min", "not allowed here", "notifications are off", "could not send", "not valid", "no title"). Nothing is sent when the title, message, addresses or link are not valid. When Teknoir answers "too many", the node also holds back until the time it asks for.

The node never writes the title, the message or an address to the log.

## Notify from a robot

A robot's own Devstudio cannot reach Teknoir's notification service. Send the event to the cloud Devstudio of your teamspace over MQTT instead:

1. In the robot's Devstudio, add an `mqtt out` node and publish the event to a topic on the robot, for example `alerts/high-temperature`.
2. In the cloud Devstudio, add an `mqtt in` node that subscribes to the same topic.
3. Connect it to a `teknoir-notification` node. Set the title, or choose a message property for it.

See `examples/notify-when-a-value-is-high.json` for a small flow to import (menu, Import, Examples or paste the file).

## Settings

`TEKNOIR_NOTIFY_URL` overrides the address the node posts to. The default works in a Teknoir Devstudio.

## Develop and test

```
npm install
npm test
```

The tests start a local HTTP server on 127.0.0.1 and send nothing anywhere else.

To try the node in an editor, go to `./debug` and run `npm install` and `npm start`.
