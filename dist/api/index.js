export function bindApi(operations) {
    function preview(input) {
        return operations.preview(input);
    }
    function resolveLaunch(input) {
        return operations.resolveLaunch(input);
    }
    return { preview, resolveLaunch };
}
