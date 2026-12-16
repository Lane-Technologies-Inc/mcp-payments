import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {callerResolver, demoSessions, requestAuthenticator} from './caller.js';
import {createClub} from './club.js';
import {readTemplateConfig} from './config.js';
import {addCourt, addRental, bookingTools, checkAvailability, checkoutBooking, removeItem, viewBooking} from './tools.js';

const config = readTemplateConfig();
const {port: PORT, host: HOST, clientId: LANE_CLIENT_ID, clientSecret: LANE_CLIENT_SECRET, resource: RESOURCE} = config;
const callerOf = callerResolver(requestAuthenticator(config));

const lane = createLanePayments({
  clientId: LANE_CLIENT_ID,
  clientSecret: LANE_CLIENT_SECRET,
  resource: RESOURCE,
  resolveCaller: callerOf,
});

const club = createClub();
const tools = bookingTools(lane, club);

const server = new MCPServer({name: 'court-reservation', version: '0.1.0'});
server.use(demoSessions());
server.tool(checkAvailability, tools.check_availability);
server.tool(addCourt, tools.add_court);
server.tool(addRental, tools.add_rental);
server.tool(removeItem, tools.remove_item);
server.tool(viewBooking, tools.view_booking);
server.tool(checkoutBooking, tools.checkout_booking);

await server.listen(PORT, {host: HOST});
